// Exocomp Standalone Native Runtime & CLI (`exocomp-native`)
//
// Fuses:
//   1. `libexocomp.a` (Verin native C11 archive, caps: none, ambientSyscalls: 0)
//      -> TS/JS parser, security gate, Type Sidecar, `dyn` Bytecode VM, `.exoc` snapshots,
//         `EXO1`/`wasm`/`llvm` emitters
//   2. Zero-LLVM TPDE Core JIT (`exocomp_jit_core.cpp`, compiled as library)
//      -> Direct `EXO1` -> Braun SSA -> x86-64 / ARM64 machine code with baked-in
//         fuel, stack-depth, bounds checks, inline hardware math, and 21-entry allowlist.
//
// ZERO Node.js. ZERO libLLVM. ZERO pipe IPC.
// Subcommands:
//   exocomp-native [run|eval] <file.ts|-e 'code'> [--mode auto|dyn|jit|aot] [--fuel N] [--max-mem B] [--max-depth N] [--iters N] [--warmup N]
//   exocomp-native check   <file.ts|-e 'code'>
//   exocomp-native inspect <file.ts|-e 'code'>
//   exocomp-native snapshot <file.ts|-e 'code'> [--results '<json>'] [--fuel N] [--max-mem B]
//   exocomp-native resume   <snapHex> [--results '<json>'] [--fuel N] [--max-mem B]
//   exocomp-native --stdio   (framed EVAL or NDJSON {"op":"eval"|"check"|"snapshot"|"resume",...})
//   exocomp-native --mcp     (Model Context Protocol JSON-RPC 2.0 server over stdio)

#define EXO_JIT_AS_LIBRARY 1
#include "exocomp_jit_core.cpp"

#include "exocomp.h"

#include <sys/stat.h>

namespace {

static std::string_view verinStrView(VerinVal v) {
  if ((v & VERIN_TAG_MASK) != VERIN_TAG_STR) return {};
  const auto *s = reinterpret_cast<const VerinStr *>(v & VERIN_PTR_MASK);
  if (!s || !s->ptr) return {};
  return std::string_view(s->ptr, s->len);
}

static bool extractJsonBool(std::string_view json, std::string_view key) {
  std::string pat = "\"" + std::string(key) + "\":";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return false;
  pos += pat.size();
  while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) ++pos;
  return json.compare(pos, 4, "true") == 0;
}

static std::string extractJsonString(std::string_view json, std::string_view key) {
  std::string pat = "\"" + std::string(key) + "\":";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return {};
  pos += pat.size();
  while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) ++pos;
  if (pos >= json.size() || json[pos] != '"') return {};
  ++pos;
  std::string out;
  while (pos < json.size()) {
    char c = json[pos++];
    if (c == '"') break;
    if (c == '\\' && pos < json.size()) {
      char e = json[pos++];
      if (e == 'n') out.push_back('\n');
      else if (e == 'r') out.push_back('\r');
      else if (e == 't') out.push_back('\t');
      else if (e == '"' || e == '\\' || e == '/') out.push_back(e);
      else out.push_back(e);
    } else {
      out.push_back(c);
    }
  }
  return out;
}

static int64_t extractJsonInt(std::string_view json, std::string_view key, int64_t defVal) {
  std::string pat = "\"" + std::string(key) + "\":";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return defVal;
  pos += pat.size();
  while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) ++pos;
  if (pos >= json.size()) return defVal;
  char *endPtr = nullptr;
  long long v = std::strtoll(json.data() + pos, &endPtr, 10);
  if (endPtr == json.data() + pos) return defVal;
  return static_cast<int64_t>(v);
}

static std::string extractJsonIdRaw(std::string_view json) {
  std::string pat = "\"id\":";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return "null";
  pos += pat.size();
  while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) ++pos;
  if (pos >= json.size()) return "null";
  if (json[pos] == '"') {
    size_t start = pos++;
    while (pos < json.size() && json[pos] != '"') {
      if (json[pos] == '\\' && pos + 1 < json.size()) pos += 2;
      else ++pos;
    }
    if (pos < json.size()) ++pos;
    return std::string(json.substr(start, pos - start));
  }
  size_t start = pos;
  while (pos < json.size() && json[pos] != ',' && json[pos] != '}' && json[pos] != ' ' && json[pos] != '\n') ++pos;
  return std::string(json.substr(start, pos - start));
}

static uint64_t fnv1a64(std::string_view s) {
  uint64_t h = 14695981039346656037ULL;
  for (unsigned char c : s) { h ^= c; h *= 1099511628211ULL; }
  return h;
}

static bool fileExists(const std::string &p) {
  struct stat st{};
  return ::stat(p.c_str(), &st) == 0;
}

static std::string runCachedAotClang(VerinMachine *m, const std::string &src, int iters, int warmup) {
  using Clock = std::chrono::steady_clock;
  auto msBetween = [](Clock::time_point a, Clock::time_point b) {
    return std::chrono::duration<double, std::milli>(b - a).count();
  };
  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);
  auto t0 = Clock::now();
  VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
  VerinVal vTgt = verin_str_lit(hdr, "llvm", 4);
  VerinVal irRes = exocomp_view_aotCompileJs(m, vSrc, vTgt);
  auto t1 = Clock::now();
  std::string irJson(verinStrView(irRes));
  verin_rt_reset_step(hdr);

  if (irJson.find("\"status\":\"rejected\"") != std::string::npos) return irJson;
  if (!extractJsonBool(irJson, "hasMain")) {
    return "{\"status\":\"rejected\",\"kind\":\"AotNoEntry\",\"message\":\"Script not eligible for static aot; use --mode auto or --mode dyn\"}";
  }
  std::string llIr = extractJsonString(irJson, "llvmIr");
  uint64_t h = fnv1a64(llIr);
  char hexH[24];
  std::snprintf(hexH, sizeof(hexH), "%016llx", static_cast<unsigned long long>(h));

  std::string cacheDir = ".exocomp-cache";
  ::mkdir(cacheDir.c_str(), 0755);
  std::string llPath = cacheDir + "/native-aot-" + hexH + ".ll";
  std::string drvPath = cacheDir + "/native-aot-" + hexH + ".c";
  std::string binPath = cacheDir + "/native-aot-" + hexH + ".bin";
  bool cached = fileExists(binPath);
  double clangMs = 0.0;
  if (!cached) {
    { std::ofstream f(llPath); f << llIr; }
    {
      std::ofstream f(drvPath);
      f << "#include <stdio.h>\n#include <stdlib.h>\n#include <time.h>\n"
        << "double exo_aot___exo_main(void);\n"
        << "static double now_ns(void){ struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (double)ts.tv_sec*1e9 + (double)ts.tv_nsec; }\n"
        << "int main(int argc, char** argv){\n"
        << "  int it = argc>1 ? atoi(argv[1]) : 1; int wm = argc>2 ? atoi(argv[2]) : 0; if(it<1) it=1;\n"
        << "  double v=0.0; for(int i=0;i<wm;i++) v=exo_aot___exo_main();\n"
        << "  double t0=now_ns(); for(int i=0;i<it;i++) v=exo_aot___exo_main(); double t1=now_ns();\n"
        << "  printf(\"{\\\"value\\\":%.17g,\\\"runUs\\\":%.4f}\\n\", v, (t1-t0)/1000.0/(double)it);\n"
        << "  return 0;\n}\n";
    }
    auto tc0 = Clock::now();
    std::string cmd = "clang -O3 -Wno-override-module \"" + llPath + "\" \"" + drvPath + "\" -lm -o \"" + binPath + "\" 2>/dev/null";
    int rc = std::system(cmd.c_str());
    auto tc1 = Clock::now();
    clangMs = msBetween(tc0, tc1);
    if (rc != 0) {
      return "{\"status\":\"faulted\",\"mode\":\"aot\",\"message\":\"clang -O3 compilation failed\"}";
    }
  }
  std::string runCmd = "\"" + binPath + "\" " + std::to_string(std::max(1, iters)) + " " + std::to_string(std::max(0, warmup));
  FILE *fp = ::popen(runCmd.c_str(), "r");
  if (!fp) return "{\"status\":\"faulted\",\"mode\":\"aot\",\"message\":\"Failed to execute cached AOT binary\"}";
  char rbuf[512];
  std::string rOut;
  while (std::fgets(rbuf, sizeof(rbuf), fp)) rOut += rbuf;
  ::pclose(fp);
  while (!rOut.empty() && (rOut.back() == '\n' || rOut.back() == '\r')) rOut.pop_back();
  auto t2 = Clock::now();
  // Splice metadata into JSON
  if (!rOut.empty() && rOut.front() == '{' && rOut.back() == '}') {
    rOut.pop_back();
    std::ostringstream os;
    os << "{\"status\":\"completed\",\"mode\":\"aot\",\"cached\":" << (cached ? "true" : "false")
       << ",\"frontendMs\":" << msBetween(t0, t1)
       << ",\"clangCompileMs\":" << clangMs
       << ",\"endToEndMs\":" << msBetween(t0, t2)
       << "," << rOut.substr(1) << "}";
    return os.str();
  }
  return "{\"status\":\"faulted\",\"mode\":\"aot\",\"message\":\"Invalid AOT binary output\"}";
}

static std::string runNativeRequest(VerinMachine *m, const std::string &src,
                                    const std::string &mode, int iters, int warmup,
                                    int64_t fuel, uint32_t maxMem, uint32_t maxDepth) {
  using Clock = std::chrono::steady_clock;
  auto msBetween = [](Clock::time_point a, Clock::time_point b) {
    return std::chrono::duration<double, std::milli>(b - a).count();
  };

  if (mode == "aot" || mode == "llvm") {
    return runCachedAotClang(m, src, iters, warmup);
  }

  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);

  if (mode == "dyn") {
    VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
    VerinVal res = exocomp_view_evalJs(m, vSrc, static_cast<double>(fuel), static_cast<double>(maxMem));
    std::string out(verinStrView(res));
    verin_rt_reset_step(hdr);
    return out;
  }

  // `auto` or `jit`: compile TS -> compact binary EXO1 in-process (native C call!)
  auto t0 = Clock::now();
  VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
  VerinVal vTgt = verin_str_lit(hdr, "exoir", 5);
  VerinVal irRes = exocomp_view_aotCompileJs(m, vSrc, vTgt);
  auto t1 = Clock::now();
  std::string irJson(verinStrView(irRes));
  double frontendMs = msBetween(t0, t1);

  if (irJson.find("\"status\":\"rejected\"") != std::string::npos) {
    verin_rt_reset_step(hdr);
    return irJson;
  }

  bool hasMain = extractJsonBool(irJson, "hasMain");
  if (!hasMain) {
    if (mode == "auto") {
      verin_rt_reset_step(hdr);
      VerinVal vSrc2 = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
      VerinVal dynRes = exocomp_view_evalJs(m, vSrc2, static_cast<double>(fuel), static_cast<double>(maxMem));
      std::string out(verinStrView(dynRes));
      verin_rt_reset_step(hdr);
      return out;
    }
    verin_rt_reset_step(hdr);
    return "{\"status\":\"rejected\",\"kind\":\"JitNoEntry\",\"message\":\"Script not eligible for static jit; use --mode auto or --mode dyn\"}";
  }

  std::string hex = extractJsonString(irJson, "exoIrHex");
  verin_rt_reset_step(hdr);

  std::vector<exo::u8> exoBytes = exo::hexToBytes(hex);
  auto jr = exo::compileAndRunExo1(exoBytes.data(), exoBytes.size(), iters, warmup, fuel, maxMem, maxDepth);
  auto t2 = Clock::now();
  double totalEndToEndMs = msBetween(t0, t2);

  std::ostringstream os;
  os.precision(15);
#if defined(EXO_ARCH_X64)
  const char *arch = "x86_64";
#else
  const char *arch = "arm64";
#endif
#if defined(__APPLE__)
  const char *osName = "darwin";
#else
  const char *osName = "linux";
#endif
  if (jr.ok) {
    os << "{\"status\":\"completed\",\"mode\":\"jit\",\"arch\":\"" << arch << "\",\"os\":\"" << osName << "\"";
    if (std::isnan(jr.value)) os << ",\"value\":\"NaN\"";
    else if (std::isinf(jr.value)) os << ",\"value\":" << (jr.value > 0 ? "\"Infinity\"" : "\"-Infinity\"");
    else os << ",\"value\":" << jr.value;
    os << ",\"fuelUsed\":" << jr.fuelUsed
       << ",\"frontendMs\":" << frontendMs
       << ",\"decodeSsaMs\":" << jr.decodeSsaMs
       << ",\"tpdeCompileMs\":" << jr.tpdeCompileMs
       << ",\"mapMs\":" << jr.mapMs
       << ",\"runUs\":" << jr.runUs
       << ",\"endToEndMs\":" << totalEndToEndMs
       << ",\"mappedBytes\":" << jr.mappedBytes
       << ",\"scratchBytesUsed\":" << jr.scratchBytes
       << "}";
  } else {
    os << "{\"status\":\"faulted\",\"mode\":\"jit\",\"arch\":\"" << arch << "\",\"os\":\"" << osName << "\""
       << ",\"stage\":" << exo::jsonEscape(jr.stage)
       << ",\"kind\":" << exo::jsonEscape(jr.trapCode != exo::TRAP_NONE ? exo::trapName(jr.trapCode) : "JitError")
       << ",\"message\":" << exo::jsonEscape(jr.error)
       << ",\"fuelUsed\":" << jr.fuelUsed
       << ",\"frontendMs\":" << frontendMs
       << ",\"endToEndMs\":" << totalEndToEndMs
       << "}";
  }
  return os.str();
}

static std::string runCheck(VerinMachine *m, const std::string &src) {
  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);
  VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
  VerinVal res = exocomp_view_checkJs(m, vSrc);
  std::string out(verinStrView(res));
  verin_rt_reset_step(hdr);
  return out;
}

static std::string runInspect(VerinMachine *m, const std::string &src) {
  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);
  VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
  VerinVal res = exocomp_view_inspectJs(m, vSrc);
  std::string out(verinStrView(res));
  verin_rt_reset_step(hdr);
  return out;
}

static std::string runSnapshot(VerinMachine *m, const std::string &src, const std::string &resultsJson, int64_t fuel, uint32_t maxMem) {
  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);
  VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
  VerinVal vRes = verin_str_lit(hdr, resultsJson.data(), static_cast<uint32_t>(resultsJson.size()));
  VerinVal res = exocomp_view_snapshotJs(m, vSrc, vRes, static_cast<double>(fuel), static_cast<double>(maxMem));
  std::string out(verinStrView(res));
  verin_rt_reset_step(hdr);
  return out;
}

static std::string runResume(VerinMachine *m, const std::string &snapHex, const std::string &resultsJson, int64_t fuel, uint32_t maxMem) {
  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);
  VerinVal vSnap = verin_str_lit(hdr, snapHex.data(), static_cast<uint32_t>(snapHex.size()));
  VerinVal vRes = verin_str_lit(hdr, resultsJson.data(), static_cast<uint32_t>(resultsJson.size()));
  VerinVal res = exocomp_view_resumeJs(m, vSnap, vRes, static_cast<double>(fuel), static_cast<double>(maxMem));
  std::string out(verinStrView(res));
  verin_rt_reset_step(hdr);
  return out;
}

static void runMcpServer(VerinMachine *m) {
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    std::string method = extractJsonString(line, "method");
    std::string idRaw = extractJsonIdRaw(line);
    if (method == "notifications/initialized") continue;
    if (method == "initialize") {
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":" << idRaw
                << ",\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}}"
                << ",\"serverInfo\":{\"name\":\"exocomp-native\",\"version\":\"0.1.0\"}}}\n" << std::flush;
    } else if (method == "tools/list") {
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":" << idRaw
                << ",\"result\":{\"tools\":["
                << "{\"name\":\"exocomp_eval\",\"description\":\"Execute TypeScript/JavaScript inside Exocomp zero-cap sandbox (auto jit/dyn)\","
                << "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\"},\"fuel\":{\"type\":\"number\"}},\"required\":[\"code\"]}},"
                << "{\"name\":\"exocomp_check\",\"description\":\"Static syntax, security gate, and host tool manifest check\","
                << "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\"}},\"required\":[\"code\"]}}"
                << "]}}\n" << std::flush;
    } else if (method == "tools/call") {
      std::string name = extractJsonString(line, "name");
      std::string code = extractJsonString(line, "code");
      std::string mode = extractJsonString(line, "mode");
      if (mode.empty()) mode = "auto";
      int64_t fuel = extractJsonInt(line, "fuel", 10000000LL);
      std::string resJson = (name == "exocomp_check")
          ? runCheck(m, code)
          : runNativeRequest(m, code, mode, 1, 0, fuel, 8u * 1024u * 1024u, 512u);
      bool isErr = resJson.find("\"status\":\"completed\"") == std::string::npos &&
                   resJson.find("\"status\":\"suspended\"") == std::string::npos;
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":" << idRaw
                << ",\"result\":{\"content\":[{\"type\":\"text\",\"text\":" << exo::jsonEscape(resJson)
                << "}],\"isError\":" << (isErr ? "true" : "false") << "}}\n" << std::flush;
    } else if (idRaw != "null") {
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":" << idRaw
                << ",\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n" << std::flush;
    }
  }
}

} // namespace

int main(int argc, char **argv) {
  std::string cmd = "run";
  std::string mode = "auto";
  std::string inlineCode;
  bool hasInline = false;
  std::string filePath;
  std::string resultsJson = "[]";
  bool stdioMode = false;
  bool mcpMode = false;
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 10000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (i == 1 && (a == "run" || a == "eval" || a == "check" || a == "inspect" || a == "snapshot" || a == "resume")) {
      cmd = a;
    } else if (a == "--stdio") stdioMode = true;
    else if (a == "--mcp") mcpMode = true;
    else if (a == "--mode" && i + 1 < argc) mode = argv[++i];
    else if (a == "--results" && i + 1 < argc) resultsJson = argv[++i];
    else if (a == "-e" && i + 1 < argc) { hasInline = true; inlineCode = argv[++i]; }
    else if (a == "--iters" && i + 1 < argc) iters = std::max(1, std::atoi(argv[++i]));
    else if (a == "--warmup" && i + 1 < argc) warmup = std::max(0, std::atoi(argv[++i]));
    else if (a == "--fuel" && i + 1 < argc) fuel = std::max<int64_t>(1, std::atoll(argv[++i]));
    else if (a == "--max-mem" && i + 1 < argc) maxMem = static_cast<uint32_t>(std::max<long long>(4096, std::atoll(argv[++i])));
    else if (a == "--max-depth" && i + 1 < argc) maxDepth = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
    else if (a == "-v" || a == "--version") {
      std::cout << "{\"name\":\"exocomp-native\",\"version\":\"0.1.0\",\"caps\":\"none\",\"backends\":[\"dyn\",\"jit\",\"aot\"],\"zeroNode\":true,\"zeroLlvm\":true}\n";
      return 0;
    } else if (a == "-h" || a == "--help") {
      std::cout << "Exocomp Standalone Native Runtime (Zero Node.js, Zero libLLVM)\n"
                << "Usage:\n"
                << "  exocomp-native [run|eval] <file.ts|-e 'code'> [--mode auto|dyn|jit|aot] [--fuel N] [--max-mem B] [--max-depth N] [--iters N] [--warmup N]\n"
                << "  exocomp-native check    <file.ts|-e 'code'>\n"
                << "  exocomp-native inspect  <file.ts|-e 'code'>\n"
                << "  exocomp-native snapshot <file.ts|-e 'code'> [--results '<json>'] [--fuel N] [--max-mem B]\n"
                << "  exocomp-native resume   <snapHex> [--results '<json>'] [--fuel N] [--max-mem B]\n"
                << "  exocomp-native --stdio   (framed EVAL or NDJSON {\"op\":\"eval|check|snapshot|resume\",...})\n"
                << "  exocomp-native --mcp     (Model Context Protocol JSON-RPC 2.0 server)\n";
      return 0;
    } else if (a[0] != '-') {
      filePath = a;
    }
  }

  VerinMachine *m = exocomp_machine_new(100000000, 1);
  exocomp_machine_start(m);

  if (mcpMode) {
    runMcpServer(m);
    exocomp_machine_free(m);
    return 0;
  }

  if (stdioMode) {
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.empty()) continue;
      if (line == "QUIT") break;
      if (line.rfind("EVAL ", 0) == 0) {
        char rMode[32] = "auto";
        int rIters = 1, rWarm = 0;
        long long rFuel = 10000000LL;
        unsigned long long rMem = 8ULL * 1024 * 1024;
        unsigned int rDepth = 512;
        size_t rLen = 0;
        if (std::sscanf(line.c_str(), "EVAL %31s %d %d %lld %llu %u %zu",
                        rMode, &rIters, &rWarm, &rFuel, &rMem, &rDepth, &rLen) != 7) {
          std::cout << "{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad EVAL header\"}\n" << std::flush;
          continue;
        }
        std::string payload(rLen, '\0');
        if (rLen > 0) std::cin.read(payload.data(), static_cast<std::streamsize>(rLen));
        std::string res = runNativeRequest(m, payload, rMode, std::max(1, rIters), std::max(0, rWarm),
                                           rFuel, static_cast<uint32_t>(rMem), rDepth);
        std::cout << res << "\n" << std::flush;
      } else if (line.front() == '{') {
        std::string op = extractJsonString(line, "op");
        std::string code = extractJsonString(line, "code");
        std::string rMode = extractJsonString(line, "mode");
        if (rMode.empty()) rMode = "auto";
        int64_t rFuel = extractJsonInt(line, "fuel", 10000000LL);
        uint32_t rMem = static_cast<uint32_t>(extractJsonInt(line, "maxMem", 8LL * 1024 * 1024));
        if (op == "check") std::cout << runCheck(m, code) << "\n" << std::flush;
        else if (op == "inspect") std::cout << runInspect(m, code) << "\n" << std::flush;
        else if (op == "snapshot") {
          std::string tr = extractJsonString(line, "results");
          if (tr.empty()) tr = "[]";
          std::cout << runSnapshot(m, code, tr, rFuel, rMem) << "\n" << std::flush;
        } else if (op == "resume") {
          std::string snap = extractJsonString(line, "snapshotHex");
          std::string tr = extractJsonString(line, "results");
          if (tr.empty()) tr = "[]";
          std::cout << runResume(m, snap, tr, rFuel, rMem) << "\n" << std::flush;
        } else {
          std::cout << runNativeRequest(m, code, rMode, 1, 0, rFuel, rMem, 512u) << "\n" << std::flush;
        }
      }
    }
    exocomp_machine_free(m);
    return 0;
  }

  std::string src;
  if (hasInline) {
    src = inlineCode;
  } else if (!filePath.empty()) {
    if (cmd == "resume" && !fileExists(filePath)) {
      src = filePath; // snapHex passed directly as positional arg
    } else {
      std::ifstream f(filePath);
      if (!f) {
        std::cout << "{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open file\"}\n";
        exocomp_machine_free(m);
        return 1;
      }
      src.assign((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    }
  } else {
    src.assign((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
  }

  std::string out;
  if (cmd == "check") out = runCheck(m, src);
  else if (cmd == "inspect") out = runInspect(m, src);
  else if (cmd == "snapshot") out = runSnapshot(m, src, resultsJson, fuel, maxMem);
  else if (cmd == "resume") out = runResume(m, src, resultsJson, fuel, maxMem);
  else out = runNativeRequest(m, src, mode, iters, warmup, fuel, maxMem, maxDepth);

  std::cout << out << "\n";
  bool ok = out.find("\"status\":\"completed\"") != std::string::npos ||
            out.find("\"status\":\"suspended\"") != std::string::npos ||
            out.find("\"ok\":true") != std::string::npos;
  exocomp_machine_free(m);
  return ok ? 0 : 1;
}

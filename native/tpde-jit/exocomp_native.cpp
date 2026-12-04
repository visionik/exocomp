// Exocomp Standalone Native Runtime (`exocomp-native`)
//
// Fuses:
//   1. `libexocomp.a` (Verin native C11 archive, caps: none, ambientSyscalls: 0)
//      -> TS/JS parser, security gate, Type Sidecar, `dyn` Bytecode VM, `EXO1`/`wasm`/`llvm` emitters
//   2. Zero-LLVM TPDE Core JIT (`exocomp_jit_core.cpp`, compiled as library)
//      -> Direct `EXO1` -> Braun SSA -> x86-64 / ARM64 machine code with baked-in
//         fuel, stack-depth, bounds checks, and 20-entry math allowlist.
//
// ZERO Node.js. ZERO libLLVM. ZERO pipe IPC.
// True single-binary <5ms OS cold start & sub-ms in-process cold 1-shot!

#define EXO_JIT_AS_LIBRARY 1
#include "exocomp_jit_core.cpp"

#include "exocomp.h"

namespace {

static std::string_view verinStrView(VerinVal v) {
  if ((v & VERIN_TAG_MASK) != VERIN_TAG_STR) return {};
  const auto *s = reinterpret_cast<const VerinStr *>(v & VERIN_PTR_MASK);
  if (!s || !s->ptr) return {};
  return std::string_view(s->ptr, s->len);
}

// Fast targeted extractor for `"exoIrHex":"..."` and `"hasMain":true` from Exocomp JSON envelope
static bool extractJsonBool(std::string_view json, std::string_view key) {
  std::string pat = "\"" + std::string(key) + "\":";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return false;
  pos += pat.size();
  return json.compare(pos, 4, "true") == 0;
}

static std::string extractJsonString(std::string_view json, std::string_view key) {
  std::string pat = "\"" + std::string(key) + "\":\"";
  size_t pos = json.find(pat);
  if (pos == std::string_view::npos) return {};
  pos += pat.size();
  size_t end = json.find('"', pos);
  if (end == std::string_view::npos) return {};
  return std::string(json.substr(pos, end - pos));
}

static std::string runNativeRequest(VerinMachine *m, const std::string &src,
                                    const std::string &mode, int iters, int warmup,
                                    int64_t fuel, uint32_t maxMem, uint32_t maxDepth) {
  using Clock = std::chrono::steady_clock;
  auto msBetween = [](Clock::time_point a, Clock::time_point b) {
    return std::chrono::duration<double, std::milli>(b - a).count();
  };

  auto *hdr = reinterpret_cast<VerinRtHeader *>(m);
  verin_rt_reset_step(hdr);

  if (mode == "dyn") {
    auto t0 = Clock::now();
    VerinVal vSrc = verin_str_lit(hdr, src.data(), static_cast<uint32_t>(src.size()));
    VerinVal res = exocomp_view_evalJs(m, vSrc, static_cast<double>(fuel), static_cast<double>(maxMem));
    auto t1 = Clock::now();
    std::string out(verinStrView(res));
    verin_rt_reset_step(hdr);
    (void)msBetween(t0, t1);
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
      // Seamless sound fallback to native `dyn` Bytecode VM!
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

} // namespace

int main(int argc, char **argv) {
  std::string mode = "auto";
  std::string inlineCode;
  bool hasInline = false;
  std::string filePath;
  bool stdioMode = false;
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 10000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "run" || a == "eval") continue;
    else if (a == "--stdio") stdioMode = true;
    else if (a == "--mode" && i + 1 < argc) mode = argv[++i];
    else if (a == "-e" && i + 1 < argc) { hasInline = true; inlineCode = argv[++i]; }
    else if (a == "--iters" && i + 1 < argc) iters = std::max(1, std::atoi(argv[++i]));
    else if (a == "--warmup" && i + 1 < argc) warmup = std::max(0, std::atoi(argv[++i]));
    else if (a == "--fuel" && i + 1 < argc) fuel = std::max<int64_t>(1, std::atoll(argv[++i]));
    else if (a == "--max-mem" && i + 1 < argc) maxMem = static_cast<uint32_t>(std::max<long long>(4096, std::atoll(argv[++i])));
    else if (a == "--max-depth" && i + 1 < argc) maxDepth = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
    else if (a == "-h" || a == "--help") {
      std::cout << "Usage: exocomp-native [run|eval] <file.ts|-e 'code'> [--mode auto|dyn|jit] [--fuel N] [--max-mem B] [--max-depth N] [--iters N] [--warmup N]\n"
                << "       exocomp-native --stdio   (EVAL <mode> <iters> <warmup> <fuel> <maxMem> <maxDepth> <byteLen>\\n<ts-source>)\n";
      return 0;
    } else if (a[0] != '-') {
      filePath = a;
    }
  }

  VerinMachine *m = exocomp_machine_new(100000000, 1);
  exocomp_machine_start(m);

  if (stdioMode) {
    std::string line;
    while (std::getline(std::cin, line)) {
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
      }
    }
    exocomp_machine_free(m);
    return 0;
  }

  std::string src;
  if (hasInline) {
    src = inlineCode;
  } else if (!filePath.empty()) {
    std::ifstream f(filePath);
    if (!f) {
      std::cout << "{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open file\"}\n";
      exocomp_machine_free(m);
      return 1;
    }
    src.assign((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
  } else {
    src.assign((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
  }

  std::string out = runNativeRequest(m, src, mode, iters, warmup, fuel, maxMem, maxDepth);
  std::cout << out << "\n";
  bool ok = out.find("\"status\":\"completed\"") != std::string::npos;
  exocomp_machine_free(m);
  return ok ? 0 : 1;
}

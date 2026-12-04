// Exocomp Host-Side TPDE-LLVM In-Memory Native JIT Runner
// Compiles Exocomp's Phase 5 LLVM IR directly to executable native machine code
// via tpde-llvm (Linux x86-64/ARM64 ElfMapper & macOS Apple Silicon MAP_JIT).
//
// Security invariants:
//  - NEVER uses dlsym(RTLD_DEFAULT, ...): external symbols resolve ONLY against
//    a hardcoded 19-entry math/memory allowlist.
//  - Large local array allocas (>4 KB) in __exo_main are rewritten to a bounded,
//    16B-aligned heap scratch arena (prevents macOS 16 KB guard-page SIGSEGV &
//    enforces maxMemBytes).
//  - Core Exocomp (libexocomp.a / exocomp.wasm) remains 100% caps: none.

#include <llvm/IR/Constants.h>
#include <llvm/IR/IRBuilder.h>
#include <llvm/IR/Instructions.h>
#include <llvm/IR/IntrinsicInst.h>
#include <llvm/IR/Intrinsics.h>
#include <llvm/IR/LLVMContext.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/PassManager.h>
#include <llvm/IRReader/IRReader.h>
#include <llvm/Passes/PassBuilder.h>
#include <llvm/Support/MemoryBuffer.h>
#include <llvm/Support/SourceMgr.h>
#include <llvm/TargetParser/Host.h>
#include <llvm/TargetParser/Triple.h>
#include <llvm/Transforms/Utils/Mem2Reg.h>

#include "tpde-llvm/LLVMCompiler.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
#include <memory>
#include <sstream>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace {

// Exact IEEE-754-2019 NaN-propagating & signed-zero-exact min/max helpers
// (bridges @llvm.minimum.f64 / @llvm.maximum.f64 which TPDE-LLVM omits in favor of minimumnum/maximumnum).
extern "C" double exo_tpde_fmin_ieee(double a, double b) {
  if (std::isnan(a) || std::isnan(b)) {
    return std::numeric_limits<double>::quiet_NaN();
  }
  if (a == 0.0 && b == 0.0) {
    return (std::signbit(a) || std::signbit(b)) ? -0.0 : 0.0;
  }
  return a < b ? a : b;
}

extern "C" double exo_tpde_fmax_ieee(double a, double b) {
  if (std::isnan(a) || std::isnan(b)) {
    return std::numeric_limits<double>::quiet_NaN();
  }
  if (a == 0.0 && b == 0.0) {
    return (std::signbit(a) && std::signbit(b)) ? -0.0 : 0.0;
  }
  return a > b ? a : b;
}

// Hardened 19-entry allowlist symbol resolver (ZERO ambient dlsym exposure!)
void *resolveAllowlistedSymbol(std::string_view name) {
  // On macOS, some libcalls might carry a leading underscore; normalize cleanly.
  if (!name.empty() && name[0] == '_') {
    name.remove_prefix(1);
  }
  static const std::unordered_map<std::string_view, void *> kAllowlist = {
      {"exp", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::exp))},
      {"exp2", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::exp2))},
      {"log", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::log))},
      {"log2", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::log2))},
      {"log10", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::log10))},
      {"sin", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::sin))},
      {"cos", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::cos))},
      {"tan", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::tan))},
      {"tanh", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::tanh))},
      {"atan2", reinterpret_cast<void *>(static_cast<double (*)(double, double)>(&std::atan2))},
      {"pow", reinterpret_cast<void *>(static_cast<double (*)(double, double)>(&std::pow))},
      {"floor", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::floor))},
      {"ceil", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::ceil))},
      {"trunc", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::trunc))},
      {"round", reinterpret_cast<void *>(static_cast<double (*)(double)>(&std::round))},
      {"fmod", reinterpret_cast<void *>(static_cast<double (*)(double, double)>(&std::fmod))},
      {"memset", reinterpret_cast<void *>(&std::memset)},
      {"memcpy", reinterpret_cast<void *>(&std::memcpy)},
      {"exo_tpde_fmin_ieee", reinterpret_cast<void *>(&exo_tpde_fmin_ieee)},
      {"exo_tpde_fmax_ieee", reinterpret_cast<void *>(&exo_tpde_fmax_ieee)},
  };
  auto it = kAllowlist.find(name);
  return it != kAllowlist.end() ? it->second : nullptr;
}

struct ScratchArena {
  void *base = nullptr;
  size_t capacity = 0;
  size_t used = 0;

  explicit ScratchArena(size_t cap) : capacity(cap) {
    if (cap > 0) {
      if (posix_memalign(&base, 64, cap) != 0) {
        base = nullptr;
      } else {
        std::memset(base, 0, cap);
      }
    }
  }
  ~ScratchArena() {
    if (base) std::free(base);
  }
  void *alloc(size_t bytes, size_t align = 16) {
    size_t off = (used + (align - 1)) & ~(align - 1);
    if (off + bytes > capacity || !base) return nullptr;
    used = off + bytes;
    return static_cast<uint8_t *>(base) + off;
  }
};

// Rewrite @llvm.minimum.f64 / @llvm.maximum.f64 and large array allocas (>4KB),
// then run LLVM's ultra-fast PromotePass (mem2reg) so scalar locals live in hardware registers.
bool prepareModuleForTpde(llvm::Module &mod, ScratchArena &scratch, bool runMem2Reg, std::string &errOut) {
  auto &ctx = mod.getContext();
  auto *f64Ty = llvm::Type::getDoubleTy(ctx);
  auto *i64Ty = llvm::Type::getInt64Ty(ctx);
  auto *ptrTy = llvm::PointerType::getUnqual(ctx);
  auto *binF64Ty = llvm::FunctionType::get(f64Ty, {f64Ty, f64Ty}, false);

  llvm::FunctionCallee fminFn = nullptr;
  llvm::FunctionCallee fmaxFn = nullptr;

  std::vector<llvm::CallInst *> minMaxCalls;
  std::vector<std::pair<llvm::AllocaInst *, size_t>> largeAllocas;
  std::vector<llvm::AllocaInst *> nonEntryAllocas;

  const auto &dl = mod.getDataLayout();
  for (auto &fn : mod) {
    if (fn.isDeclaration()) continue;
    auto *entryBB = &fn.getEntryBlock();
    for (auto &bb : fn) {
      for (auto &inst : bb) {
        if (auto *ii = llvm::dyn_cast<llvm::IntrinsicInst>(&inst)) {
          if (ii->getIntrinsicID() == llvm::Intrinsic::minimum ||
              ii->getIntrinsicID() == llvm::Intrinsic::maximum) {
            minMaxCalls.push_back(ii);
          }
        } else if (auto *ai = llvm::dyn_cast<llvm::AllocaInst>(&inst)) {
          if (auto *arrTy = llvm::dyn_cast<llvm::ArrayType>(ai->getAllocatedType())) {
            size_t elemBytes = static_cast<size_t>(dl.getTypeAllocSize(arrTy->getElementType()));
            size_t totalBytes = static_cast<size_t>(arrTy->getNumElements()) * elemBytes;
            if (totalBytes > 4096) {
              largeAllocas.emplace_back(ai, totalBytes);
              continue;
            }
          }
          if (&bb != entryBB) {
            nonEntryAllocas.push_back(ai);
          }
        }
      }
    }
  }

  for (auto *ai : nonEntryAllocas) {
    auto &entryBB = ai->getFunction()->getEntryBlock();
    ai->moveBefore(entryBB.getFirstInsertionPt());
  }

  for (auto *ci : minMaxCalls) {
    auto *ii = llvm::cast<llvm::IntrinsicInst>(ci);
    bool isMin = ii->getIntrinsicID() == llvm::Intrinsic::minimum;
    if (isMin && !fminFn) fminFn = mod.getOrInsertFunction("exo_tpde_fmin_ieee", binF64Ty);
    if (!isMin && !fmaxFn) fmaxFn = mod.getOrInsertFunction("exo_tpde_fmax_ieee", binF64Ty);
    llvm::IRBuilder<> builder(ci);
    auto *rep = builder.CreateCall(isMin ? fminFn : fmaxFn, {ci->getArgOperand(0), ci->getArgOperand(1)});
    ci->replaceAllUsesWith(rep);
    ci->eraseFromParent();
  }

  // Replace large stack array allocas (>4 KB) with bounded 16B-aligned heap pointers
  // (eliminates macOS 16 KB guard-page SIGSEGV without needing ___chkstk_darwin!)
  for (auto &[ai, bytes] : largeAllocas) {
    void *ptr = scratch.alloc(bytes, 16);
    if (!ptr) {
      errOut = "Scratch arena capacity exceeded for local array allocation";
      return false;
    }
    auto *addrInt = llvm::ConstantInt::get(i64Ty, reinterpret_cast<uintptr_t>(ptr));
    auto *ptrConst = llvm::ConstantExpr::getIntToPtr(addrInt, ptrTy);
    ai->replaceAllUsesWith(ptrConst);
    ai->eraseFromParent();
  }

  if (runMem2Reg) {
    llvm::PassBuilder pb;
    llvm::FunctionAnalysisManager fam;
    llvm::LoopAnalysisManager lam;
    llvm::CGSCCAnalysisManager cgam;
    llvm::ModuleAnalysisManager mam;
    pb.registerModuleAnalyses(mam);
    pb.registerCGSCCAnalyses(cgam);
    pb.registerFunctionAnalyses(fam);
    pb.registerLoopAnalyses(lam);
    pb.crossRegisterProxies(lam, fam, cgam, mam);

    llvm::FunctionPassManager fpm;
    fpm.addPass(llvm::PromotePass());
    for (auto &fn : mod) {
      if (!fn.isDeclaration()) {
        fpm.run(fn, fam);
      }
    }
  }
  return true;
}

double nowMs() {
  using Clock = std::chrono::steady_clock;
  return std::chrono::duration<double, std::milli>(Clock::now().time_since_epoch()).count();
}

std::string jsonEscape(std::string_view s) {
  std::string out = "\"";
  for (char c : s) {
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else out += c;
  }
  out += '"';
  return out;
}

std::string formatDoubleJson(double v) {
  if (std::isnan(v)) return "\"NaN\"";
  if (std::isinf(v)) return v < 0 ? "\"-Infinity\"" : "\"Infinity\"";
  if (v == 0.0) return "0";
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%.17g", v);
  return std::string(buf);
}

const char *hostArchStr() {
#if defined(__aarch64__)
  return "aarch64";
#elif defined(__x86_64__)
  return "x86_64";
#else
  return "unknown";
#endif
}

const char *hostOsStr() {
#if defined(__APPLE__)
  return "darwin";
#elif defined(__linux__)
  return "linux";
#else
  return "other";
#endif
}

std::string compileAndRunIr(
    const std::string &irText,
    const std::string &entryName,
    const std::vector<double> &scalarArgs,
    int iters,
    int warmup,
    bool runMem2Reg,
    size_t maxMemBytes) {
  llvm::LLVMContext ctx;
  llvm::SMDiagnostic diag;

  double t0 = nowMs();
  auto buf = llvm::MemoryBuffer::getMemBufferCopy(irText, "exocomp.ll");
  auto mod = llvm::parseIR(buf->getMemBufferRef(), diag, ctx);
  double tParse = nowMs() - t0;
  if (!mod) {
    std::string errMsg;
    llvm::raw_string_ostream os(errMsg);
    diag.print("exocomp-tpde-jit", os);
    return "{\"status\":\"error\",\"stage\":\"parse\",\"message\":" + jsonEscape(errMsg) + "}";
  }

  ScratchArena scratch(maxMemBytes);
  double t1 = nowMs();
  std::string prepErr;
  if (!prepareModuleForTpde(*mod, scratch, runMem2Reg, prepErr)) {
    return "{\"status\":\"error\",\"stage\":\"prep\",\"message\":" + jsonEscape(prepErr) + "}";
  }
  double tPrep = nowMs() - t1;

  llvm::Triple triple(llvm::sys::getProcessTriple());
  auto compiler = tpde_llvm::LLVMCompiler::create(triple);
  if (!compiler) {
    return "{\"status\":\"error\",\"stage\":\"target\",\"message\":" +
           jsonEscape("Unsupported triple: " + triple.str()) + "}";
  }

  double t2 = nowMs();
  auto mapper = compiler->compile_and_map(*mod, resolveAllowlistedSymbol);
  double tCompile = nowMs() - t2;
  if (!mapper) {
    return "{\"status\":\"error\",\"stage\":\"compile\",\"message\":\"TPDE compile_and_map failed\"}";
  }

  llvm::Function *fn = mod->getFunction(entryName);
  if (!fn) {
    return "{\"status\":\"error\",\"stage\":\"lookup\",\"message\":" +
           jsonEscape("Symbol not found: " + entryName) + "}";
  }
  void *addr = mapper.lookup_global(fn);
  if (!addr) {
    return "{\"status\":\"error\",\"stage\":\"lookup\",\"message\":" +
           jsonEscape("Mapped address missing for: " + entryName) + "}";
  }

  auto invoke = [&]() -> double {
    switch (scalarArgs.size()) {
    case 0: return reinterpret_cast<double (*)()>(addr)();
    case 1: return reinterpret_cast<double (*)(double)>(addr)(scalarArgs[0]);
    case 2: return reinterpret_cast<double (*)(double, double)>(addr)(scalarArgs[0], scalarArgs[1]);
    case 3: return reinterpret_cast<double (*)(double, double, double)>(addr)(scalarArgs[0], scalarArgs[1], scalarArgs[2]);
    case 4: return reinterpret_cast<double (*)(double, double, double, double)>(addr)(scalarArgs[0], scalarArgs[1], scalarArgs[2], scalarArgs[3]);
    default: return std::numeric_limits<double>::quiet_NaN();
    }
  };

  double result = invoke();
  for (int w = 0; w < warmup; ++w) {
    (void)invoke();
  }

  double runUs = 0.0;
  if (iters > 0) {
    std::vector<double> samples;
    samples.reserve(15);
    int rounds = iters >= 15 ? 15 : 1;
    int perRound = iters >= 15 ? std::max(1, iters / 15) : iters;
    for (int r = 0; r < rounds; ++r) {
      double s0 = nowMs();
      for (int k = 0; k < perRound; ++k) {
        result = invoke();
      }
      samples.push_back(((nowMs() - s0) * 1000.0) / static_cast<double>(perRound));
    }
    std::sort(samples.begin(), samples.end());
    runUs = samples[samples.size() / 2];
  }

  auto [basePtr, mappedBytes] = mapper.get_mapped_range();
  (void)basePtr;
  std::ostringstream oss;
  oss << "{\"status\":\"completed\""
      << ",\"arch\":\"" << hostArchStr() << "\""
      << ",\"os\":\"" << hostOsStr() << "\""
      << ",\"triple\":" << jsonEscape(triple.str())
      << ",\"entry\":" << jsonEscape(entryName)
      << ",\"mem2reg\":" << (runMem2Reg ? "true" : "false")
      << ",\"value\":" << formatDoubleJson(result)
      << ",\"parseMs\":" << tParse
      << ",\"prepMs\":" << tPrep
      << ",\"tpdeCompileMs\":" << tCompile
      << ",\"totalCompileMs\":" << (tParse + tPrep + tCompile)
      << ",\"runUs\":" << runUs
      << ",\"mappedBytes\":" << mappedBytes
      << ",\"scratchBytesUsed\":" << scratch.used
      << "}";
  return oss.str();
}

} // namespace

int main(int argc, char **argv) {
  std::string irPath = "-";
  std::string entryName = "exo_aot___exo_main";
  std::vector<double> scalarArgs;
  int iters = 1;
  int warmup = 0;
  bool runMem2Reg = true;
  bool stdioMode = false;
  size_t maxMemBytes = 8 * 1024 * 1024;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--entry" && i + 1 < argc) entryName = argv[++i];
    else if (a == "--arg" && i + 1 < argc) scalarArgs.push_back(std::strtod(argv[++i], nullptr));
    else if (a == "--iters" && i + 1 < argc) iters = std::atoi(argv[++i]);
    else if (a == "--warmup" && i + 1 < argc) warmup = std::atoi(argv[++i]);
    else if (a == "--max-mem" && i + 1 < argc) maxMemBytes = static_cast<size_t>(std::strtoull(argv[++i], nullptr, 10));
    else if (a == "--no-mem2reg") runMem2Reg = false;
    else if (a == "--stdio") stdioMode = true;
    else if (a == "--help" || a == "-h") {
      std::cout << "Usage: exocomp-tpde-jit [file.ll | -] [--entry sym] [--arg x ...] [--iters N] [--warmup W] [--no-mem2reg] [--stdio]\n";
      return 0;
    } else {
      irPath = a;
    }
  }

  if (stdioMode) {
    // Persistent line-framed protocol:
    // Header line: "RUN <entry> <iters> <warmup> <mem2reg:0|1> <irByteLen>\n" followed by <irByteLen> raw bytes
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line == "QUIT") break;
      std::istringstream iss(line);
      std::string cmd, ent;
      int it = 1, wu = 0, m2r = 1;
      size_t irLen = 0;
      if (!(iss >> cmd >> ent >> it >> wu >> m2r >> irLen) || cmd != "RUN") {
        std::cout << "{\"status\":\"error\",\"stage\":\"protocol\",\"message\":\"Expected: RUN <entry> <iters> <warmup> <mem2reg> <len>\"}\n" << std::flush;
        continue;
      }
      std::string ir(irLen, '\0');
      std::cin.read(ir.data(), static_cast<std::streamsize>(irLen));
      std::cout << compileAndRunIr(ir, ent, {}, it, wu, m2r != 0, maxMemBytes) << "\n" << std::flush;
    }
    return 0;
  }

  std::string irText;
  if (irPath == "-") {
    std::ostringstream ss;
    ss << std::cin.rdbuf();
    irText = ss.str();
  } else {
    std::ifstream ifs(irPath);
    if (!ifs) {
      std::cout << "{\"status\":\"error\",\"stage\":\"io\",\"message\":" << jsonEscape("Cannot open: " + irPath) << "}\n";
      return 1;
    }
    std::ostringstream ss;
    ss << ifs.rdbuf();
    irText = ss.str();
  }

  std::string out = compileAndRunIr(irText, entryName, scalarArgs, iters, warmup, runMem2Reg, maxMemBytes);
  std::cout << out << "\n";
  return out.find("\"status\":\"completed\"") != std::string::npos ? 0 : 1;
}

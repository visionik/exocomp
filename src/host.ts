/**
 * Exocomp Host Durability, Lazy Tool Catalog, Observation & Error ABI.
 *
 * Designed for AI Agent Code Mode: matches and extends Psychoscript's host ergonomics
 * (`Host.fn`, `Host.durableFn`, `Host.namespace`, `Host.observe`, `Host.fail`, `Host.missing`)
 * with automatic Levenshtein "Did you mean?" suggestions, value-depth & output-byte caps,
 * and SHA-256 EXOC v2 durable token persistence.
 */

export interface HostCallContext {
  /** Deterministic call key stable across idempotent retries and durable resumes. */
  readonly key: string;
  /** Resolved tool path segments (e.g., `["git", "status"]`). */
  readonly path: readonly string[];
  /** Arguments passed from guest code. */
  readonly args: readonly unknown[];
  /** Cancellation signal aborted when the run/session aborts or times out. */
  readonly signal: AbortSignal;
  /** Returns true when the runtime is currently suspending this run. */
  readonly suspending: () => boolean;
}

export interface HostFnOptions {
  type?: "sync" | "async";
  /** Whether this call may be safely re-executed on resume after a suspend. */
  idempotent?: boolean | ((args: readonly unknown[]) => boolean);
}

export interface HostFnSpec {
  readonly __exoHostKind: "fn";
  readonly fn: (args: readonly unknown[], call: HostCallContext) => unknown | Promise<unknown>;
  readonly type: "sync" | "async";
  readonly idempotent: boolean | ((args: readonly unknown[]) => boolean);
}

export interface DurableFnOptions<TToken = unknown> {
  /** Start durable work once; return a JSON-serializable token persisted inside EXOC v2. */
  start: (args: readonly unknown[], call: HostCallContext) => TToken | Promise<TToken>;
  /** Wait for completion from the durable token (called initially AND after any resume). */
  wait: (token: TToken, call: HostCallContext) => unknown | Promise<unknown>;
  /** Optional cleanup hook called if the run is aborted/cancelled before wait completes. */
  cancel?: (token: TToken) => void | Promise<void>;
}

export interface HostDurableFnSpec<TToken = unknown> {
  readonly __exoHostKind: "durableFn";
  readonly start: DurableFnOptions<TToken>["start"];
  readonly wait: DurableFnOptions<TToken>["wait"];
  readonly cancel?: DurableFnOptions<TToken>["cancel"];
}

export interface HostMissingResult {
  readonly __exoHostKind: "missing";
  readonly message: string;
  readonly suggestions: readonly string[];
}

export interface HostNamespaceOptions {
  /** Return available child keys under `path` (used for discovery and fuzzy suggestions). */
  keys: (path: readonly string[]) => readonly string[];
  /** Lazily resolve a leaf callable or nested namespace at `path`, or return `Host.missing(...)`. */
  resolve: (path: readonly string[]) => HostCallable | HostMissingResult | undefined;
}

export interface HostNamespaceSpec {
  readonly __exoHostKind: "namespace";
  readonly keys: HostNamespaceOptions["keys"];
  readonly resolve: HostNamespaceOptions["resolve"];
}

export type ObserveOutcome =
  | { readonly status: "success"; readonly value: unknown; readonly durationMs: number }
  | { readonly status: "failure"; readonly error: unknown; readonly durationMs: number }
  | { readonly status: "interrupted"; readonly durationMs: number };

export interface HostObserveHooks {
  before?: (call: HostCallContext) => void | Promise<void>;
  after?: (call: HostCallContext, outcome: ObserveOutcome) => void | Promise<void>;
}

export interface HostObservedSpec {
  readonly __exoHostKind: "observed";
  readonly target: HostCallable | HostNamespaceSpec;
  readonly hooks: HostObserveHooks;
}

export type PlainHostFn = (...args: any[]) => unknown | Promise<unknown>;
export type HostCallable = PlainHostFn | HostFnSpec | HostDurableFnSpec<any> | HostObservedSpec;
export type HostEntry = HostCallable | HostNamespaceSpec | { [key: string]: HostEntry };
export type HostToolMap = Record<string, HostEntry>;

/** Typed host failure error forwarded to guest code with structured `kind` and `suggestions`. */
export class HostFailure extends Error {
  readonly kind: string;
  readonly suggestions: readonly string[];

  constructor(kind: string, message: string, suggestions: readonly string[] = []) {
    super(message);
    this.name = "HostFailure";
    this.kind = kind;
    this.suggestions = suggestions;
  }
}

/** Raised when `suspend()` is requested while a non-idempotent host call is in flight. */
export class SuspendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuspendError";
  }
}

export const Host = {
  /** Wrap a sync or async host function with optional idempotency metadata. */
  fn(
    f: (args: readonly unknown[], call: HostCallContext) => unknown | Promise<unknown>,
    options: HostFnOptions = {},
  ): HostFnSpec {
    return {
      __exoHostKind: "fn",
      fn: f,
      type: options.type ?? "sync",
      idempotent: options.idempotent ?? false,
    };
  },

  /** Define a durable host job whose JSON token persists across EXOC v2 suspend/resume. */
  durableFn<TToken = unknown>(options: DurableFnOptions<TToken>): HostDurableFnSpec<TToken> {
    return {
      __exoHostKind: "durableFn",
      start: options.start,
      wait: options.wait,
      cancel: options.cancel,
    };
  },

  /** Define a lazy tool catalog for large (100+ tool) MCP namespaces with fuzzy suggestions. */
  namespace(options: HostNamespaceOptions): HostNamespaceSpec {
    return {
      __exoHostKind: "namespace",
      keys: options.keys,
      resolve: options.resolve,
    };
  },

  /** Attach structured `before` / `after` audit/tracing hooks (silent on suspend). */
  observe<T extends HostCallable | HostNamespaceSpec>(target: T, hooks: HostObserveHooks): HostObservedSpec {
    return {
      __exoHostKind: "observed",
      target,
      hooks,
    };
  },

  /** Create a structured catchable host error with custom `kind` and optional typo suggestions. */
  fail(kind: string, message: string, suggestions: readonly string[] = []): HostFailure {
    return new HostFailure(kind, message, suggestions);
  },

  /** Return from `Host.namespace.resolve` when a tool path does not exist. */
  missing(message: string, suggestions: readonly string[] = []): HostMissingResult {
    return {
      __exoHostKind: "missing",
      message,
      suggestions,
    };
  },
} as const;

/** Classic Levenshtein edit distance for fast "Did you mean?" AX suggestions. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/** Suggest up to `maxSuggestions` closest tool names using Levenshtein distance. */
export function suggestClosest(query: string, candidates: readonly string[], maxSuggestions = 3): string[] {
  const scored: Array<{ name: string; dist: number }> = [];
  const qLow = query.toLowerCase();
  const maxDist = Math.max(2, Math.floor(query.length * 0.45));
  for (const c of candidates) {
    const d = levenshtein(qLow, c.toLowerCase());
    if (d <= maxDist || c.toLowerCase().includes(qLow) || qLow.includes(c.toLowerCase())) {
      scored.push({ name: c, dist: d });
    }
  }
  scored.sort((x, y) => x.dist - y.dist || x.name.localeCompare(y.name));
  return scored.slice(0, maxSuggestions).map((s) => s.name);
}

/** Validate nesting depth of values crossing the host/guest boundary. */
export function checkValueDepth(val: unknown, maxDepth: number, cur = 0): void {
  if (cur > maxDepth) {
    throw new TypeError(`Value nesting depth exceeded limit (${maxDepth})`);
  }
  if (val === null || typeof val !== "object") return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) checkValueDepth(val[i], maxDepth, cur + 1);
  } else {
    for (const v of Object.values(val as Record<string, unknown>)) {
      checkValueDepth(v, maxDepth, cur + 1);
    }
  }
}

export interface ResolvedHostTool {
  readonly spec: HostFnSpec | HostDurableFnSpec<any>;
  readonly hooks: readonly HostObserveHooks[];
  readonly path: readonly string[];
}

export type HostResolveResult =
  | { readonly ok: true; readonly tool: ResolvedHostTool }
  | { readonly ok: false; readonly message: string; readonly suggestions: readonly string[] };

/** Collect known tool names from a HostToolMap (including top-level namespace keys) for suggestions. */
export function collectKnownToolNames(tools: HostToolMap): string[] {
  const out: string[] = [];
  const walk = (prefix: string, entry: HostEntry) => {
    if (!entry) return;
    if (typeof entry === "function") {
      out.push(prefix);
      return;
    }
    const kind = (entry as any).__exoHostKind;
    if (kind === "fn" || kind === "durableFn") {
      out.push(prefix);
      return;
    }
    if (kind === "observed") {
      walk(prefix, (entry as HostObservedSpec).target);
      return;
    }
    if (kind === "namespace") {
      const ns = entry as HostNamespaceSpec;
      for (const k of ns.keys([])) {
        out.push(prefix ? `${prefix}.${k}` : k);
      }
      return;
    }
    if (typeof entry === "object") {
      for (const [k, v] of Object.entries(entry)) {
        walk(prefix ? `${prefix}.${k}` : k, v);
      }
    }
  };
  for (const [k, v] of Object.entries(tools)) {
    walk(k, v);
  }
  return out;
}

/** Resolve a dotted tool name (e.g. `"git.status"` or `"kv.get"`) against a `HostToolMap`. */
export function resolveHostTool(tools: HostToolMap, toolName: string): HostResolveResult {
  const hooks: HostObserveHooks[] = [];
  const fullPath = toolName.split(".").filter(Boolean);

  const unwrapCallable = (target: HostEntry, path: readonly string[]): HostResolveResult => {
    if (typeof target === "function") {
      return {
        ok: true,
        tool: {
          spec: { __exoHostKind: "fn", fn: (args) => (target as PlainHostFn)(...args), type: "async", idempotent: false },
          hooks,
          path,
        },
      };
    }
    const kind = (target as any)?.__exoHostKind;
    if (kind === "observed") {
      const obs = target as HostObservedSpec;
      hooks.push(obs.hooks);
      return unwrapCallable(obs.target, path);
    }
    if (kind === "fn" || kind === "durableFn") {
      return { ok: true, tool: { spec: target as HostFnSpec | HostDurableFnSpec<any>, hooks, path } };
    }
    return {
      ok: false,
      message: `Tool '${toolName}' is not callable`,
      suggestions: suggestClosest(toolName, collectKnownToolNames(tools)),
    };
  };

  // 1. Direct flat key match (e.g., `{ "git.status": fn }`)
  if (Object.prototype.hasOwnProperty.call(tools, toolName)) {
    return unwrapCallable(tools[toolName]!, fullPath);
  }

  // 2. Prefix walk through nested objects or `Host.namespace`
  let cur: HostEntry | undefined = tools;
  for (let i = 0; i < fullPath.length; i++) {
    const seg = fullPath[i]!;
    if (!cur || typeof cur !== "object") break;

    // Unwrap observed namespace wrappers along the path
    while (cur && typeof cur === "object" && (cur as any).__exoHostKind === "observed") {
      const obs = cur as HostObservedSpec;
      hooks.push(obs.hooks);
      cur = obs.target;
    }

    if ((cur as any).__exoHostKind === "namespace") {
      const ns = cur as HostNamespaceSpec;
      const relPath = fullPath.slice(i);
      const res = ns.resolve(relPath);
      if (!res) {
        const prefix = fullPath.slice(0, i).join(".");
        const avail = ns.keys(relPath.slice(0, -1)).map((k) => (prefix ? `${prefix}.${k}` : k));
        return {
          ok: false,
          message: `Tool '${toolName}' not found`,
          suggestions: suggestClosest(toolName, avail.length > 0 ? avail : collectKnownToolNames(tools)),
        };
      }
      if ((res as any).__exoHostKind === "missing") {
        const miss = res as HostMissingResult;
        return { ok: false, message: miss.message, suggestions: miss.suggestions };
      }
      return unwrapCallable(res as HostEntry, fullPath);
    }

    if (Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = (cur as Record<string, HostEntry>)[seg];
    } else {
      cur = undefined;
      break;
    }
  }

  // Handle leaf after full path walk (possibly wrapped in Host.observe)
  if (cur !== undefined && cur !== tools) {
    return unwrapCallable(cur, fullPath);
  }

  const known = collectKnownToolNames(tools);
  return {
    ok: false,
    message: `Tool '${toolName}' is not registered in the host capability manifest`,
    suggestions: suggestClosest(toolName, known),
  };
}

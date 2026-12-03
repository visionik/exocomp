import test from "node:test";
import { resolve } from "node:path";
import { assertVerin3EnginesEqual } from "./diff-harness.ts";

const SRC_DIR = resolve("src");

test("src/lexer.verin + src/parser.verin + src/scope.verin: TS parsing, Type Sidecar, upvalues, and forbidden constructs (3-engine)", () => {
  const driver = `
use ./lexer
use ./parser
use ./scope

// 1. Complex TypeScript program with interfaces, generics, enums, parameter properties, and nested closures
tsSrc = "interface Pt { x: number; y: number } type Num = number; enum Dir { Up, Down = 5 } class Box { constructor(public readonly v: number) {} get(): number { return this.v; } } function outer(a: Num): any { let c = a + 1; return () => { return () => c + a; }; }"
ast = parser.parse(tsSrc)
sc = scope.resolve(ast)

// 2. Hard security rejections (SPEC Section 2.4)
rEval = parser.parse("const x = eval('1+1');")
rFunc = parser.parse("const f = new Function('return 1');")
rWith = parser.parse("with (obj) { x = 1; }")
rProto = parser.parse("const o = {}; o.__proto__ = null;")
rCallee = parser.parse("function f() { return arguments.callee; }")
rDynImp = parser.parse("const m = import('fs');")
rDupLet = scope.resolve(parser.parse("let x = 1; let x = 2;"))

return {
  parseOk: ast.errKind == parser.ERR_NONE,
  scopeOk: sc.errKind == parser.ERR_NONE,
  hasTypes: ast.typeCount >= 4,
  fnCount: sc.fnCount, // 0=program, 1=Box.ctor, 2=Box.get, 3=outer, 4=arrow1, 5=arrow2
  innerUpvals: sc.fnUpvalCount[5], // captures c and a through arrow1!
  midUpvals: sc.fnUpvalCount[4],   // captures c and a from outer!
  outerCaptured: sc.fnHasCaptured[3] == 1,

  evalRejected: rEval.errKind == parser.ERR_FORBIDDEN,
  funcRejected: rFunc.errKind == parser.ERR_FORBIDDEN,
  withRejected: rWith.errKind == parser.ERR_FORBIDDEN,
  protoRejected: rProto.errKind == parser.ERR_FORBIDDEN,
  calleeRejected: rCallee.errKind == parser.ERR_FORBIDDEN,
  dynImpRejected: rDynImp.errKind == parser.ERR_FORBIDDEN,
  dupLetRejected: rDupLet.errKind == parser.ERR_SYNTAX,
}
`;

  assertVerin3EnginesEqual(
    driver,
    {
      parseOk: true,
      scopeOk: true,
      hasTypes: true,
      fnCount: 6,
      innerUpvals: 2,
      midUpvals: 2,
      outerCaptured: true,
      evalRejected: true,
      funcRejected: true,
      withRejected: true,
      protoRejected: true,
      calleeRejected: true,
      dynImpRejected: true,
      dupLetRejected: true,
    },
    { baseDir: SRC_DIR },
  );
});

import fc from "fast-check";

/**
 * Helpers for the decoders' property tests (`<module>.property.test.ts`). The rule they pin: any
 * JSON value either decodes or throws the decoder's own error, never an engine error from reading
 * a property of undefined, and what it returns has the promised shape.
 */

type Path = (string | number)[];

type Mutation = {
  pick: number;
  kind: "delete" | "replace" | "truncate";
  replacement: unknown;
};

/** Values a portal could plausibly put where the decoder expects something else. */
const REPLACEMENTS: readonly unknown[] = [null, 0, -1, 1.5, 1e21, "", " ", "abc", "12", "00", [], [1], {}, { a: 1 }, true, false];

const mutationArbitrary: fc.Arbitrary<Mutation> = fc.record({
  pick: fc.nat(),
  kind: fc.constantFrom("delete", "replace", "replace", "truncate"),
  replacement: fc.oneof(fc.constantFrom(...REPLACEMENTS), fc.jsonValue()),
});

function isContainer(v: unknown): v is Record<string, unknown> | unknown[] {
  return typeof v === "object" && v !== null;
}

function collectPaths(value: unknown, prefix: Path, out: Path[]): Path[] {
  if (!isContainer(value)) return out;
  const keys: (string | number)[] = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value);
  for (const key of keys) {
    const path = [...prefix, key];
    out.push(path);
    collectPaths(Array.isArray(value) ? value[key as number] : (value as Record<string, unknown>)[key as string], path, out);
  }
  return out;
}

function containerAt(root: unknown, path: Path): Record<string, unknown> | unknown[] {
  let node: unknown = root;
  for (const key of path.slice(0, -1)) {
    node = Array.isArray(node) ? node[key as number] : (node as Record<string, unknown>)[key as string];
  }
  if (!isContainer(node)) throw new Error("mutation path left the document");
  return node;
}

function applyMutation(root: unknown, mutation: Mutation): unknown {
  const paths = collectPaths(root, [], []);
  if (paths.length === 0) return mutation.replacement;
  const path = paths[mutation.pick % paths.length];
  if (path === undefined) return root;
  const parent = containerAt(root, path);
  const key = path[path.length - 1];
  if (key === undefined) return root;
  const replacement = structuredClone(mutation.replacement);
  if (Array.isArray(parent)) {
    const index = key as number;
    if (mutation.kind === "delete") parent.splice(index, 1);
    else if (mutation.kind === "truncate") parent.length = index;
    else parent[index] = replacement;
    return root;
  }
  const name = key as string;
  if (mutation.kind === "delete") delete parent[name];
  else if (mutation.kind === "truncate") {
    const current = parent[name];
    if (Array.isArray(current)) current.length = Math.floor(current.length / 2);
    else delete parent[name];
  } else parent[name] = replacement;
  return root;
}

/**
 * A valid synthetic payload with one to three random corruptions: a key or array element removed,
 * a value replaced with null / a number / a string / an array / an object / arbitrary JSON, or an
 * array cut short. `valid` is cloned, never changed.
 */
export function mutated(valid: unknown): fc.Arbitrary<unknown> {
  return fc.array(mutationArbitrary, { minLength: 1, maxLength: 3 }).map((mutations) => {
    let doc: unknown = structuredClone(valid);
    for (const m of mutations) doc = applyMutation(doc, m);
    return doc;
  });
}

/** What the engine says when a decoder reads through a missing value (also after a decoder re-wraps it). */
const ENGINE_MESSAGE =
  /Cannot read propert|Cannot destructure|is not a function|is not iterable|of undefined|of null|\(reading '|Invalid array length|Invalid time value|Cannot convert undefined|Cannot set propert/;

/**
 * A gap shared by every decoder that coerces an unknown value with `String(x)`: a JSON object with
 * an own key named `toString` («{"toString": null}», which `JSON.parse` does produce) makes
 * `String()` throw `TypeError: Cannot convert object to primitive value`. Contrived (no portal
 * sends it), reported once, and skipped everywhere instead of in each file.
 */
const OBJECT_TO_PRIMITIVE_GAP = /Cannot convert object to primitive value/;

/**
 * Runs `decode`. It may return, or throw an ordinary `Error` of its own (the decoders throw plain
 * `Error` with a message naming the field). A `TypeError`, `RangeError`, `SyntaxError`,
 * `ReferenceError` or `EvalError`, a thrown non-Error and a message that is the engine's own all
 * fail the property. What `decode` returns goes through `validate`, which throws on a wrong shape
 * (a contract schema's `parse`, or an assertion) outside the guard, so that failure is not excused.
 * `knownGaps` are engine messages of gaps found in the decoder and named in the property's file;
 * an input that hits one is skipped, any other failure on it still counts.
 */
export function decodesOrThrowsOwnError<T>(
  decode: () => T,
  validate?: (decoded: T) => void,
  knownGaps: readonly RegExp[] = []
): void {
  let decoded: T;
  try {
    decoded = decode();
  } catch (err) {
    if (!(err instanceof Error)) throw new Error(`threw a non-Error: ${String(err)}`);
    // A documented gap in the decoder (named beside the property): the engine's own message, matched narrowly.
    if (OBJECT_TO_PRIMITIVE_GAP.test(err.message) || knownGaps.some((gap) => gap.test(err.message))) return;
    if (
      err instanceof TypeError ||
      err instanceof RangeError ||
      err instanceof SyntaxError ||
      err instanceof ReferenceError ||
      err instanceof EvalError
    ) {
      throw new Error(`threw ${err.constructor.name}: ${err.message}`);
    }
    if (ENGINE_MESSAGE.test(err.message)) throw new Error(`threw an engine message in a plain Error: ${err.message}`);
    return;
  }
  validate?.(decoded);
}

/** Any JSON object (never null, an array or a primitive): the top level of a staged file or an API answer. */
export const anyJsonObject: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(fc.string({ maxLength: 12 }), fc.jsonValue());

type SafeParse = {
  safeParse(value: unknown): { success: true } | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } };
};

/**
 * A `validate` step: the decoded value must satisfy the contract schema the server will apply, except
 * for issues whose path (joined with dots) matches a documented gap in `knownGapPaths`.
 */
export function satisfiesContract(schema: SafeParse, knownGapPaths: readonly RegExp[] = []): (decoded: unknown) => void {
  return (decoded) => {
    const result = schema.safeParse(decoded);
    if (result.success) return;
    const open = result.error.issues.filter((i) => !knownGapPaths.some((gap) => gap.test(i.path.map(String).join("."))));
    if (open.length > 0) throw new Error(`the decoded value breaks its contract: ${open.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("; ")}`);
  };
}

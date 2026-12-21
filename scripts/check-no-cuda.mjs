#!/usr/bin/env node
// Fails if any onnxruntime CUDA provider library is under node_modules.
//
// Our agents run transcription on CPU, so onnxruntime-node's postinstall
// must not download its CUDA binaries: installs set
// ONNXRUNTIME_NODE_INSTALL=skip. Run this after the install (CI's verify job
// does, in .github/workflows/ci.yml) to prove it did nothing. A folder it
// cannot read fails it.
//
//   node scripts/check-no-cuda.mjs [dir]   (default: ./node_modules)
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const FORBIDDEN = /^libonnxruntime_providers_cuda\.so/;

/**
 * Every path under `dir` whose file name is a CUDA provider library; symlinks
 * are not followed. A folder it cannot read, `dir` itself included, throws: a
 * check that could not look is not a pass.
 */
export function findCuda(dir) {
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const at = stack.pop();
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot read ${at} (${err.code ?? err.message}): not checked for CUDA libraries`);
    }
    for (const e of entries) {
      const path = join(at, e.name);
      if (e.isDirectory()) stack.push(path);
      else if (FORBIDDEN.test(e.name)) found.push(path);
    }
  }
  return found;
}

const target = resolve(process.argv[2] ?? 'node_modules');
let found;
try {
  found = findCuda(target);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
if (found.length > 0) {
  console.error(`onnxruntime CUDA libraries found (install without ONNXRUNTIME_NODE_INSTALL=skip?):\n  ${found.join('\n  ')}`);
  process.exit(1);
}
console.log(`no onnxruntime CUDA libraries under ${target}`);

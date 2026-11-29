import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readPgn } from "../src/game/botGame.js";

const botGameUrl = new URL("../src/game/botGame.ts", import.meta.url).href;

/**
 * Runs a script in its own process, so a tokenizer that never returns is
 * killed by the timeout instead of hanging the test run.
 */
function runGuarded(script: string, timeoutMs: number) {
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    timeout: timeoutMs,
    encoding: "utf8",
  });
}

for (const pgn of ["}", "]", "([", "1. e4 } e5", "(1. e4 [", "1. e4 ]", "1. e4 (1. d4 [x]) e5"]) {
  test(`a bot game of ${JSON.stringify(pgn)} is refused as illegal instead of looping`, () => {
    const run = runGuarded(
      `const { replayBotGame } = await import(${JSON.stringify(botGameUrl)});
       try { replayBotGame(${JSON.stringify(pgn)}, "white", "resignation"); console.log("returned"); }
       catch (error) { console.log(["threw", error.code, error.statusCode, error.message].join("|")); }`,
      10_000
    );
    assert.equal(run.signal, null, "the tokenizer stalled and was killed");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "threw|INVALID_BOT_GAME|400|The PGN isn't a legal game");
  });
}

test("readPgn finishes on any short string of its special characters", () => {
  // Every string up to 4 long over the alphabet, then random longer ones
  const run = runGuarded(
    `const { readPgn } = await import(${JSON.stringify(botGameUrl)});
     const alphabet = ["{", "}", "(", ")", "[", "]", ";", "%", "$", '"', "\\\\", ".", " ", "\\n", "1", "e4", "*", "-"];
     let seed = 12345;
     const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
     let count = 0;
     const run = (text) => {
       count++;
       try { readPgn(text); } catch (error) { if (error.code !== "INVALID_BOT_GAME") throw error; }
     };
     const all = (prefix, left) => {
       run(prefix);
       if (left > 0) for (const c of alphabet) all(prefix + c, left - 1);
     };
     all("", 4);
     for (let i = 0; i < 50000; i++) {
       let text = "";
       const length = 1 + Math.floor(random() * 24);
       for (let j = 0; j < length; j++) text += alphabet[Math.floor(random() * alphabet.length)];
       run(text);
     }
     console.log(count);`,
    60_000
  );
  assert.equal(run.signal, null, "the tokenizer stalled and was killed");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Number(run.stdout.trim()) > 150_000, run.stdout);
});

test("comments, variations and tags are still read as before", () => {
  const { headers, sans } = readPgn(
    '[Event "a [b] {c}"]\n[White "w"]\n\n1. e4 {a ] comment [ with ) brackets} e5 (1... c5 {x} (1... e6)) 2. Nf3 ; rest ] } [\n$1 Nc6 1-0'
  );
  assert.equal(headers.get("Event"), "a [b] {c}");
  assert.deepEqual(sans, ["e4", "e5", "Nf3", "Nc6"]);
});

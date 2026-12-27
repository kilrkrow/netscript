import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("the command explains every mistake in one line and writes nothing", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "netscript-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  const save = (name: string, text: string) => writeFileSync(path.join(cwd, name), text);
  save("good.net", 'a server "A"\nb server "B"\na -> b : 1G\nflow a -> b : tcp/80\n');
  save("syntax.net", 'a server "A"\nwhat is this\n');
  save("link.net", 'a server "A"\n\na -> nope : 1G\n');
  save("flow.net", 'a server "A"\nflow a -> nope : tcp/1\n');
  save("typo.net", 'a server "A"\nsw switch "S" teir core\n');
  save("port.net", 'a server "A" {\n  port e "e" sped 1G\n}\n');
  save("front.net", '---\ntheem: blueprint\n---\na server "A"\n');
  save("open.net", '---\ntitle: X\na server "A"\n');
  save("vlan.net", 'a server "A"\nvlan 5 "V" {\n  member nope\n}\n');

  const cases: [string[], RegExp][] = [
    [["missing.net"], /cannot read missing\.net: no such file/],
    [["good.net", "-o", "nowhere/x.svg"], /cannot write .*folder "nowhere" does not exist/],
    [["notes.txt"], /"notes\.txt" is not a \.net file/],
    [["good.net", "syntax.net"], /expected one \.net file, got 2/],
    [["good.net", "--veiw", "traffic"], /Unknown option '--veiw'/],
    [["good.net", "--view", "trafic"], /unknown view "trafic" \(have: topology, traffic\)/],
    [["good.net", "--theme", "nope"], /unknown theme "nope" \(have: clean, /],
    [["--example", "nope"], /unknown example "nope"/],
    [["syntax.net"], /syntax\.net: line 2: cannot parse/],
    [["link.net"], /link\.net: line 3: link references unknown device "nope"/],
    [["flow.net"], /flow\.net: line 2: flow references unknown device "nope"/],
    [["vlan.net"], /vlan\.net: line 3: vlan 5: unknown device "nope"/],
    [["typo.net"], /typo\.net: line 2: unexpected "teir" \(have: tier, mgmt\)/],
    [["port.net"], /port\.net: line 2: unexpected "sped" \(have: speed, media, addr\)/],
    [["front.net"], /front\.net: line 2: unknown setting "theem" \(have: title, theme\)/],
    [["open.net"], /open\.net: line 3: expected "title: /],
  ];
  for (const [args, message] of cases) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, message);
    assert.match(r.stderr, /^netscript: /);
    assert.doesNotMatch(r.stderr, /\n\s+at /, `stack trace for ${args.join(" ")}`);
    assert.ok(!existsSync(path.join(cwd, "netscript.svg")), `wrote a file for ${args.join(" ")}`);
  }

  assert.match(run("--help").stdout, /^Usage: netscript/);
  const ok = run("good.net", "--view", "traffic", "--projection", "iso", "-o", "out.svg");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(readFileSync(path.join(cwd, "out.svg"), "utf8"), /^<svg/);
});

/**
 * Display-name sanitiser (M2.2 Decision Contract rev. 5, §7; DC-NAME, DC-NAME-SCRIPT, DC-NAME-TERMS).
 */
import assert from "assert";
import { PROHIBITED_TERMS_V1, RESERVED_NAMES_V1, parseDisplayName } from "../../src/identity/displayName.js";
import { installConsoleGuard } from "./support/fixtures.js";

function name(raw: unknown, present?: boolean): string {
  const r = present === undefined ? parseDisplayName(raw) : parseDisplayName(raw, present);
  assert.ok(r.ok, `expected acceptance for ${JSON.stringify(raw)}`);
  return (r as { name: string }).name;
}
function rejected(raw: unknown): void {
  assert.deepStrictEqual(parseDisplayName(raw, true), { ok: false }, `expected INVALID_OPTIONS for ${String(raw)}`);
}

describe("identity/displayName (§7)", () => {
  installConsoleGuard();
  it("keeps a valid Latin name", () => {
    assert.strictEqual(name("Yassine_99"), "Yassine_99");
    assert.strictEqual(name("Éloïse-L."), "Éloïse-L.");
    assert.strictEqual(name("Łukasz Ćwik"), "Łukasz Ćwik"); // Latin Extended-A
  });

  it("missing, empty or blank names become Player (DC-NAME)", () => {
    assert.strictEqual(name(undefined, false), "Player");
    assert.strictEqual(name(undefined), "Player");
    assert.strictEqual(name(""), "Player");
    assert.strictEqual(name("   "), "Player");
  });

  it("wrong types and more than 32 raw code points are rejected (INVALID_OPTIONS)", () => {
    for (const v of [null, 42, true, {}, ["Ali"], undefined]) rejected(v);
    rejected("a".repeat(33));
    assert.strictEqual(name("a".repeat(16)), "a".repeat(16));
    assert.strictEqual(name("a".repeat(32)), "Player", "17–32 normalised code points fall back (stage 4)");
    // Length counts code points, not UTF-16 units: 17 astral characters (34 units) are within 32 code points.
    assert.strictEqual(name("😀".repeat(17)), "Player", "accepted at stage 1, then falls back (emoji not allowed)");
    rejected("😀".repeat(33));
  });

  it("NFC normalisation, trimming and space collapsing", () => {
    assert.strictEqual(name("José"), "José"); // decomposed → composed
    assert.strictEqual(name("  Ana   Maria  "), "Ana Maria");
  });

  it("normalised length 2–16", () => {
    assert.strictEqual(name("A"), "Player");
    assert.strictEqual(name("Ab"), "Ab");
    assert.strictEqual(name("a".repeat(16)), "a".repeat(16));
    assert.strictEqual(name("a".repeat(17)), "Player");
  });

  it("rich-text, bidi, zero-width, BOM, emoji, non-Latin and other characters fall back to Player", () => {
    for (const v of ["<sprite=1>", "<color=red>x", "a<b", "x>y", "abc‮def", "ab​cd", "﻿abc", "ab😀", "Алекс", "سارة", "ab\tcd", "ab\ncd", "a,b", "a@b", "abµ", "ab×"]) {
      assert.strictEqual(name(v), "Player", JSON.stringify(v));
    }
  });

  it("rejects U+0131 dotless i (DC-NAME-SCRIPT): admın → Player", () => {
    assert.strictEqual(name("admın"), "Player");
    assert.strictEqual(name("ııı"), "Player");
  });

  it("allows ASCII digits only, not other digits", () => {
    assert.strictEqual(name("Player123"), "Player123");
    assert.strictEqual(name("ab١٢"), "Player"); // Arabic-Indic digits
  });

  it("reserved-names v1: exact, case-insensitive, no substring or separator stripping", () => {
    assert.deepStrictEqual([...RESERVED_NAMES_V1], ["player", "zellige", "admin", "system", "server", "moderator", "support"]);
    for (const v of ["Admin", " ADMIN ", "Zellige", "player", "SuPpOrT", "moderator", "System", "server"]) assert.strictEqual(name(v), "Player", v);
    for (const v of ["Admin Team", "Serverus", "ad-min", "ad min", "Nadia", "admin2", "the.admin"]) assert.strictEqual(name(v), v.trim(), v);
  });

  it("prohibited-terms v1 is empty (DC-NAME-TERMS)", () => {
    assert.deepStrictEqual([...PROHIBITED_TERMS_V1], []);
    assert.ok(Object.isFrozen(PROHIBITED_TERMS_V1) && Object.isFrozen(RESERVED_NAMES_V1));
  });
});

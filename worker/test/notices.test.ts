import { describe, expect, it } from "vitest";
import { diffAndStore, extractUpcoming, NoticeParseError, parseNoticeDate, parseNoticeText, toNoticeItems } from "../src/sources/notices";
import { all, run } from "../src/db";
import { makeDb } from "./fakeD1";

// Synthetic fixture mirroring the real document's layout (no real school content).
const DOC = (extra = "", bodyA = "Assembly on 3rd December in the hall.") => `
**Notices**

**Date:** 30.8.26
**Member of staff:** Mr Alpha
**Topic:** Milestones
**Message**
- 7th December Grade report
- 5th January Modular exams

**Date: 12.11.26**
**Member of staff:** Ms Beta
**Topic:** Student Council
**Message**
Meetings start Sunday.

**Date:** 28.11.26
**Member of staff:** Mrs Gamma
**Topic:** Library event
${bodyA}
${extra}`;

const now = new Date("2026-12-01T03:00:00Z");

describe("notice parsing", () => {
  it("parses blocks incl. bold-wrapped dates and missing Message headers", () => {
    const b = parseNoticeText(DOC());
    expect(b.map((x) => x.topic)).toEqual(["Milestones", "Student Council", "Library event"]);
    expect(b[1]!.date).toBe("12.11.26");
    expect(b[0]!.body).toContain("7th December");
  });
  it("parses d.m.yy dates day-first and rejects impossible ones", () => {
    expect(parseNoticeDate("30.8.26")).toBe("2026-08-30");
    expect(parseNoticeDate("31.2.26")).toBeNull();
  });
});

describe("notice diffing", () => {
  const items = async (t: string) => toNoticeItems(parseNoticeText(t));
  it("announces new notices once and stays silent when unchanged", async () => {
    const db = makeDb();
    const d1 = await diffAndStore(db, await items(DOC()), now);
    expect(d1.added).toHaveLength(3);
    const d2 = await diffAndStore(db, await items(DOC()), now);
    expect([d2.added.length, d2.amended.length, d2.removed.length, d2.unchanged]).toEqual([0, 0, 0, 3]);
  });
  it("detects edits (amended) and additions", async () => {
    const db = makeDb();
    await diffAndStore(db, await items(DOC()), now);
    const d = await diffAndStore(db, await items(DOC("\n**Date:** 1.12.26\n**Member of staff:** Mr Delta\n**Topic:** New thing\nHello", "Assembly MOVED to 4th December.")), now);
    expect(d.amended.map((x) => x.topic)).toEqual(["Library event"]);
    expect(d.added.map((x) => x.topic)).toEqual(["New thing"]);
    expect((await all<{ status: string }>(db, "SELECT status FROM notices WHERE status='superseded'")).length).toBe(1);
  });
  it("detects removed notices", async () => {
    const db = makeDb();
    await diffAndStore(db, await items(DOC()), now);
    const d = await diffAndStore(db, await items(DOC().split("**Date: 12.11.26**")[0]! + "**Date:** 28.11.26\n**Member of staff:** Mrs Gamma\n**Topic:** Library event\nAssembly on 3rd December in the hall."), now);
    expect(d.removed.map((r) => r.topic)).toContain("Student Council");
  });
  it("never treats an empty parse as 'everything was deleted'", async () => {
    const db = makeDb();
    await diffAndStore(db, await items(DOC()), now);
    await expect(diffAndStore(db, [], now)).rejects.toBeInstanceOf(NoticeParseError);
    expect((await all(db, "SELECT 1 FROM notices WHERE status='active'")).length).toBe(3);
  });
  it("adopts legacy-imported notices silently (no false 'edited' alerts after migration)", async () => {
    const db = makeDb();
    const [first] = await items(DOC());
    await run(db, "INSERT INTO notices (signature,notice_key,date_text,staff,topic,summary,status,first_seen,last_seen,announced_on) VALUES (?,?,?,?,?,?,'active',?,?,?)",
      "legacy:1291580a", first!.key, first!.date, first!.staff, first!.topic, "", now.toISOString(), now.toISOString(), "2026-12-01");
    const d = await diffAndStore(db, await items(DOC()), now);
    expect(d.amended).toHaveLength(0);
    expect(d.added.map((x) => x.topic)).toEqual(["Student Council", "Library event"]);
  });
});

describe("upcoming events extraction (deterministic)", () => {
  it("finds dated mentions in the horizon only", () => {
    const up = extractUpcoming({ topic: "Milestones", summary: "7th December Grade report; 5th January exams; 10 June references" }, "2026-12-01", 28);
    expect(up).toEqual([{ date: "2026-12-07", topic: "Milestones" }]);
  });
  it("rolls into next year", () => expect(extractUpcoming({ topic: "t", summary: "due 5 January" }, "2026-12-20", 30)).toEqual([{ date: "2027-01-05", topic: "t" }]));
});

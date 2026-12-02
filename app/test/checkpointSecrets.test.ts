import { describe, expect, it } from "vitest";
import { createCheckpointSecrets, scrubCheckpointSecrets } from "../src/main/browser/checkpointSecrets";
import { JournalOwners } from "../src/main/journalOwners";

const SECRET = "Hunter2-very-secret";
const result = () => ({
  ok: true,
  fixture: {
    version: 1,
    steps: [
      { action: "goto", url: "https://a.test/login" },
      { action: "type", selector: "#u", text: "alice" },
      { action: "type", selector: "#p", text: SECRET },
      { action: "click", selector: "#go" },
    ],
  },
  complete: true,
  summary: "4 steps.",
});

describe("registry", () => {
  it("registers, reports and clears; ignores empty strings", () => {
    const r = createCheckpointSecrets();
    expect(r.hasAny()).toBe(false);
    r.register("");
    expect(r.hasAny()).toBe(false);
    r.register(SECRET);
    expect(r.hasAny()).toBe(true);
    r.clear();
    expect(r.hasAny()).toBe(false);
  });
});

describe("scrubCheckpointSecrets", () => {
  it("drops the secret step and everything after, marks a gap", () => {
    const out = scrubCheckpointSecrets(result(), new Set([SECRET])) as ReturnType<typeof result> & { gap: string };
    expect(out.fixture.steps).toHaveLength(2);
    expect(out.complete).toBe(false);
    expect(out.gap).toBe("secret");
    expect(out.summary.startsWith("4 steps.")).toBe(true);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
  it("matches a select value too", () => {
    const r = result();
    r.fixture.steps[2] = { action: "select", selector: "#p", value: SECRET } as never;
    const out = scrubCheckpointSecrets(r, new Set([SECRET])) as ReturnType<typeof result>;
    expect(out.fixture.steps).toHaveLength(2);
  });
  it("leaves the result untouched when nothing matches or nothing is registered", () => {
    const r = result();
    expect(scrubCheckpointSecrets(r, new Set(["other"]))).toBe(r);
    expect(scrubCheckpointSecrets(r, new Set())).toBe(r);
  });
  it("leaves errors and odd shapes alone", () => {
    const e = { ok: false, error: "x" };
    expect(scrubCheckpointSecrets(e, new Set([SECRET]))).toBe(e);
    expect(scrubCheckpointSecrets(null, new Set([SECRET]))).toBe(null);
    const nf = { ok: true, summary: "s" };
    expect(scrubCheckpointSecrets(nf, new Set([SECRET]))).toBe(nf);
  });
  it("keeps an existing gap", () => {
    const out = scrubCheckpointSecrets({ ...result(), complete: false, gap: "cookies" }, new Set([SECRET])) as { gap: string; complete: boolean };
    expect(out.gap).toBe("cookies");
    expect(out.complete).toBe(false);
  });
  it("does not drop the first step and keeps an empty summary clean", () => {
    const r = { ok: true, fixture: { version: 1, steps: [{ action: "type", selector: "#p", text: SECRET }] }, complete: true, summary: "" };
    const out = scrubCheckpointSecrets(r, new Set([SECRET])) as { fixture: { steps: unknown[] }; summary: string };
    expect(out.fixture.steps).toEqual([]);
    expect(out.summary).not.toContain(SECRET);
    expect(out.summary.length).toBeGreaterThan(0);
  });
});

describe("JournalOwners wiring", () => {
  const make = () => {
    const controller = {
      startJournal: () => "tok",
      stopJournal: () => true,
      captureCheckpoint: async () => result(),
    };
    const secrets = createCheckpointSecrets();
    return { secrets, owners: new JournalOwners(controller, Date.now, secrets, scrubCheckpointSecrets) };
  };
  it("scrubs captures and clears on start and stop", async () => {
    const { owners, secrets } = make();
    owners.start(1, () => true);
    owners.registerTypedSecret(SECRET);
    const out = (await owners.capture(1, "tok")) as { gap?: string };
    expect(out.gap).toBe("secret");
    owners.stop(1, "tok");
    expect(secrets.hasAny()).toBe(false);
    owners.registerTypedSecret(SECRET);
    owners.start(1, () => true);
    expect(secrets.hasAny()).toBe(false);
  });
  it("scrubs with the secrets of its start when a stop lands during the capture", async () => {
    let release!: (v: unknown) => void;
    const controller = {
      startJournal: () => "tok",
      stopJournal: () => true,
      captureCheckpoint: () => new Promise<unknown>((r) => (release = r)),
    };
    const secrets = createCheckpointSecrets();
    const owners = new JournalOwners(controller, Date.now, secrets, scrubCheckpointSecrets);
    owners.start(1, () => true);
    owners.registerTypedSecret(SECRET);
    const pending = owners.capture(1, "tok");
    owners.stop(1, "tok"); // clears the registry mid-flight
    expect(secrets.hasAny()).toBe(false);
    release(result());
    const out = (await pending) as { gap?: string; fixture: { steps: unknown[] } };
    expect(out.gap).toBe("secret");
    expect(out.fixture.steps).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
  it("values() is a copy", () => {
    const r = createCheckpointSecrets();
    r.register(SECRET);
    const v = r.values();
    r.clear();
    expect(v.has(SECRET)).toBe(true);
  });
  it("clears when the owner tab goes away", () => {
    const { owners, secrets } = make();
    owners.start(1, () => true);
    owners.registerTypedSecret(SECRET);
    owners.stopOwnedBy(1);
    expect(secrets.hasAny()).toBe(false);
  });
});

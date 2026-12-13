import { describe, expect, it } from "vitest";
import {
  LP_PTS_KEY,
  LP_TS_KEY,
  getKv,
  getLpPts,
  getLpTs,
  setKv,
  setLpPts,
  setLpTs,
} from "./kv.js";
import { openDatabase } from "./open.js";

type Bridge = ReturnType<typeof openDatabase>;

function withMemory(run: (db: Bridge) => void): void {
  const db = openDatabase(":memory:");
  try {
    run(db);
  } finally {
    db.close();
  }
}

describe("long poll cursors", () => {
  it("reads and writes lp_ts and lp_pts as text, including a pts past the safe integer range", () => {
    withMemory((db) => {
      expect(LP_TS_KEY).toBe("lp_ts");
      expect(LP_PTS_KEY).toBe("lp_pts");
      expect(getLpTs(db)).toBeNull();
      expect(getLpPts(db)).toBeNull();

      const pts = "17000000000000000001";
      setLpTs(db, "007");
      setLpPts(db, pts);

      expect(getLpTs(db)).toBe("007");
      expect(getLpPts(db)).toBe(pts);
      expect(typeof getLpPts(db)).toBe("string");

      setLpTs(db, "8");
      expect(getLpTs(db)).toBe("8");
      expect(getLpPts(db)).toBe(pts);

      setKv(db, "lp_version", "21");
      expect(getKv(db, "lp_version")).toBe("21");
      expect(getLpTs(db)).toBe("8");
      expect(getLpPts(db)).toBe(pts);
    });
  });

  it("rejects a number and an empty key", () => {
    withMemory((db) => {
      const numericPts = Number("17000000000000000001");
      expect(() => setLpPts(db, numericPts as unknown as string)).toThrow(TypeError);
      expect(() => setKv(db, "", "1")).toThrow(TypeError);
      expect(getLpPts(db)).toBeNull();
      expect(getKv(db, "missing")).toBeNull();
    });
  });
});

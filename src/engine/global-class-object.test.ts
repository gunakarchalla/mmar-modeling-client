// global-class-object: `getIcon`, the palette button's image taken from a vizRep
// code string without running it.
//
// The metamodeling client's object lists apply the same rule (vizrep-icon.ts), so
// both clients show the same image for the same vizRep: an inline `icon` first,
// then a file referenced with `getImageByUUID`, then the LAST inline `map`.
//
// `global-definition` is mocked so `three` never loads: importing it for real
// constructs a WebGLRenderer at module scope, which has no WebGL context in tests.
import { describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  files: new Map<string, [unknown, string]>([["file-1", [{}, "data:image/png;base64,FILE"]]]),
  globalObject: { selectedTab: 0, tabContext: [] as unknown[] },
}));

vi.mock("@/engine/global-definition", () => ({ globalObject: mocks.globalObject }));
vi.mock("@/resources/services/logger", () => ({ logger: { log: vi.fn(), notify: vi.fn(), error: vi.fn() } }));
vi.mock("@/resources/services/meta-utility", () => ({ metaUtility: { Files: mocks.files } }));

import { globalClassObject, GlobalClassObject } from "./global-class-object";

describe("globalClassObject.getIcon", () => {
  it("prefers an inline icon over the map", async () => {
    const vizRep = "async function vizRep(gc) { let map = 'data:MAP'; let icon = 'data:ICON'; }";
    expect(await globalClassObject.getIcon(vizRep)).toBe("data:ICON");
  });

  it("resolves an icon loaded with getImageByUUID from the file cache", async () => {
    const vizRep = "async function vizRep(gc) { let icon = await gc.expression.getImageByUUID('file-1'); }";
    expect(await globalClassObject.getIcon(vizRep)).toBe("data:image/png;base64,FILE");
  });

  it("falls back to the last inline map when no icon is defined", async () => {
    const vizRep = "async function vizRep(gc) { let map = 'data:FIRST'; map = 'data:LAST'; }";
    expect(await globalClassObject.getIcon(vizRep)).toBe("data:LAST");
  });

  it("returns an empty string when the vizRep holds no image", async () => {
    expect(await globalClassObject.getIcon("async function vizRep(gc) {}")).toBe("");
  });
});

// The palette's lists, rebuilt for the open tab's scene type on every scene open and tab
// switch. They used to grow with each one, behind the previous scene types' classes.
describe("globalClassObject.initClasses", () => {
  const bpmn = { classes: [{ uuid: "bpmn-task", name: "Task", geometry: "bpmn" }, { uuid: "bpmn-start", name: "Start Event", geometry: "s" }] };
  const game = { classes: [{ uuid: "game-task", name: "Task", geometry: "game" }] };
  const open = (palette: GlobalClassObject, sceneType: unknown) => {
    mocks.globalObject.tabContext = [{ sceneType }];
    palette.initClasses();
  };

  it("holds only the open scene type's classes, in the same arrays", () => {
    const palette = new GlobalClassObject();
    const uuids = palette.classUUID;
    open(palette, bpmn);
    open(palette, game);
    open(palette, game);

    expect(palette.classUUID).toEqual(["game-task"]);
    expect(palette.classNames).toEqual(["Task"]);
    expect(palette.classGeometry).toEqual([JSON.stringify("game")]);
    expect(palette.classUUID).toBe(uuids);
  });

  it("disarms a class the newly shown scene type does not have, and keeps one it has", () => {
    const palette = new GlobalClassObject();
    open(palette, bpmn);
    palette.setSelectedClassByUUID("bpmn-task");
    open(palette, bpmn);
    expect(palette.getSelectedClassUUID()).toBe("bpmn-task");

    open(palette, game);
    expect(palette.getSelectedClassUUID()).toBe("");
    expect(palette.getSelectedClass()).toBe("");
  });
});


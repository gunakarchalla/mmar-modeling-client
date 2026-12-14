// global-relationclass-object: the palette's relation classes for the open scene type, and
// the armed one.
//
// The lists used to grow with every scene opened and every tab switch, and the armed
// relation class was found again by its name. With a BPMN scene opened first, the
// "Sequence Flow" of a second scene type resolved to BPMN's, and drawing one threw.
//
// `global-definition` is mocked so `three` never loads (see global-class-object.test.ts).
import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({ globalObject: { selectedTab: 0, tabContext: [] as unknown[] } }));
vi.mock("@/engine/global-definition", () => ({ globalObject: mocks.globalObject }));
vi.mock("@/resources/services/logger", () => ({ logger: { log: vi.fn(), notify: vi.fn(), error: vi.fn() } }));

import { GlobalRelationclassObject } from "./global-relationclass-object";

const bpmn = { relationclasses: [{ uuid: "bpmn-flow", name: "Sequence Flow", geometry: "bpmn" }, { uuid: "bpmn-association", name: "Association", geometry: "a" }] };
const game = { relationclasses: [{ uuid: "game-flow", name: "Sequence Flow", geometry: "game" }] };

/** The palette as a scene of this scene type is opened, or its tab shown. */
function open(palette: GlobalRelationclassObject, sceneType: unknown) {
  mocks.globalObject.tabContext = [{ sceneType }];
  palette.initRelationClasses();
}

let palette: GlobalRelationclassObject;
beforeEach(() => {
  palette = new GlobalRelationclassObject();
});

describe("globalRelationclassObject", () => {
  it("holds only the open scene type's relation classes, however many were opened before", () => {
    open(palette, bpmn);
    open(palette, game);
    open(palette, game);

    expect(palette.relationClassUUID).toEqual(["game-flow"]);
    expect(palette.relationClassNames).toEqual(["Sequence Flow"]);
    expect(palette.relationClassGeometry).toEqual([JSON.stringify("game")]);
  });

  it("keeps the arrays it hands out: they are emptied and refilled, not replaced", () => {
    const uuids = palette.relationClassUUID;
    open(palette, bpmn);
    open(palette, game);

    expect(palette.relationClassUUID).toBe(uuids);
  });

  it("answers the armed relation class by uuid, when another scene type has one of the same name", () => {
    open(palette, bpmn);
    open(palette, game);
    palette.setSelectedRelationClassByUUID("game-flow");

    expect(palette.getSelectedRelationClassUUID()).toBe("game-flow");
    expect(palette.getSelectedRelationClass()).toBe("Sequence Flow");
  });

  it("disarms a relation class the newly shown scene type does not have", () => {
    open(palette, bpmn);
    palette.setSelectedRelationClassByUUID("bpmn-flow");
    open(palette, game);

    expect(palette.getSelectedRelationClassUUID()).toBe("");
    expect(palette.getSelectedRelationClass()).toBe("");
  });

  it("keeps the armed relation class when its scene type is shown again", () => {
    open(palette, game);
    palette.setSelectedRelationClassByUUID("game-flow");
    open(palette, game);

    expect(palette.getSelectedRelationClassUUID()).toBe("game-flow");
  });
});

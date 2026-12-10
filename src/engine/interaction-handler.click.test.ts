import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * When a pointer press is acted on: on the press in SelectionMode, and only once a click
 * is released in every other mode, so that a drag there turns the view and does nothing
 * else. Acting on the press made the drag that turned the view also drop an instance,
 * start or bend a relation, pick the object under the pointer or run a simulation button.
 *
 * The mode handlers themselves are stubbed: what is tested is whether, and with which
 * button, the click reaches them.
 */

const fakeGlobal = vi.hoisted(() => ({
  globalObject: {
    transformControls: { dragging: false },
    raycaster: undefined as unknown,
  },
}));
vi.mock("@/engine/global-definition", () => fakeGlobal);

const mocks = vi.hoisted(() => ({
  globalStateObject: {
    stateNames: ["SelectionMode (drag)", "ViewMode", "DrawingMode (insert)", "DrawingModeRelationClass (line)", "SimulationMode"],
    getState: vi.fn(() => "DrawingMode (insert)"),
    setState: vi.fn(),
  },
  rayHelper: { shootRay: vi.fn((event: unknown) => ({ ray: event })) },
}));
vi.mock("@/engine/global-state-object", () => ({ globalStateObject: mocks.globalStateObject }));
vi.mock("@/engine/ray-helper", () => ({ rayHelper: mocks.rayHelper }));

// The rest of the engine graph the handler pulls in, stubbed to inert objects.
vi.mock("@/engine/global-class-object", () => ({ globalClassObject: {} }));
vi.mock("@/engine/global-relationclass-object", () => ({ globalRelationclassObject: {} }));
vi.mock("@/engine/global-selected-object", () => ({ globalSelectedObject: {} }));
vi.mock("@/engine/graphic-context", () => ({ graphicContext: {}, GraphicContext: class {} }));
vi.mock("@/engine/instance-creation-handler", () => ({ instanceCreationHandler: {} }));
vi.mock("@/engine/consistency-checker", () => ({ consistencyChecker: {} }));
vi.mock("@/engine/deletion-handler", () => ({ deletionHandler: {} }));
vi.mock("@/resources/services/meta-utility", () => ({ metaUtility: {} }));
vi.mock("@/resources/services/instance-utility", () => ({ instanceUtility: {} }));
vi.mock("@/resources/services/simulation-utility", () => ({ simulationUtility: {} }));
vi.mock("@/resources/services/logger", () => ({ logger: { log: vi.fn(), notify: vi.fn(), error: vi.fn() } }));
vi.mock("@/resources/collaboration/local-change-publisher", () => ({ publishLocalChange: vi.fn() }));

const { interactionHandler } = await import("@/engine/interaction-handler");
const { resetDrawLock } = await import("@/resources/services/draw-lock");

const [SELECTION, VIEW, DRAWING, RELATION, SIMULATION] = mocks.globalStateObject.stateNames;

type PointerType = "pointerdown" | "pointerup" | "pointercancel";

/** A pointer event as the canvas gets it: which kind, which pointer and button, where. */
function pointer(type: PointerType, x: number, y: number, { button = 0, pointerId = 1 } = {}): MouseEvent {
  return { type, button, pointerId, clientX: x, clientY: y } as unknown as MouseEvent;
}

/** The mode handlers, stubbed, each recording the button of the click that reached it. */
const handlers = {
  onSelectionMode: vi.fn(),
  onViewMode: vi.fn(),
  onDrawingMode: vi.fn(),
  onDrawingModeRelationclass: vi.fn(),
  onSimulationMode: vi.fn(),
};

/** The buttons of the clicks each mode handler received, by handler. */
function received(): Record<string, number[]> {
  const result: Record<string, number[]> = {};
  for (const [name, handler] of Object.entries(handlers)) result[name] = handler.mock.calls.map(([button]) => button as number);
  return result;
}

function inMode(state: string) {
  mocks.globalStateObject.getState.mockReturnValue(state);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDrawLock();
  (interactionHandler as unknown as { pendingPress: unknown }).pendingPress = undefined;
  for (const [name, handler] of Object.entries(handlers)) {
    handler.mockReset();
    vi.spyOn(interactionHandler, name as keyof typeof handlers).mockImplementation(async () => {
      handler((interactionHandler as unknown as { clickedButton: number }).clickedButton);
    });
  }
  inMode(DRAWING);
});

describe("interaction-handler: a click or a drag", () => {
  it("acts on the press in SelectionMode, where the gizmo it attaches owns the drag", async () => {
    inMode(SELECTION);

    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100));

    expect(received().onSelectionMode).toEqual([0]);
  });

  it("drops an instance when a click in DrawingMode is released, not when it is pressed", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    expect(received().onDrawingMode).toEqual([]);

    const release = pointer("pointerup", 103, 98);
    await interactionHandler.onDocumentMouseUp(release);

    expect(received().onDrawingMode).toEqual([0]);
    // The ray is cast where the click ended.
    expect(mocks.rayHelper.shootRay).toHaveBeenCalledWith(release);
  });

  it("does nothing for a drag, which turns the view", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 160, 130));

    expect(received().onDrawingMode).toEqual([]);
    expect(mocks.rayHelper.shootRay).not.toHaveBeenCalled();
  });

  it("lets a drag in ViewMode turn the view over an object, while a click still picks it", async () => {
    inMode(VIEW);

    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 180, 100));
    expect(received().onViewMode).toEqual([]);

    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100));
    expect(received().onViewMode).toEqual([0]);
  });

  it("starts, bends or ends a relation, and runs a simulation button, on a click only", async () => {
    for (const state of [RELATION, SIMULATION]) {
      inMode(state);
      await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
      await interactionHandler.onDocumentMouseUp(pointer("pointerup", 140, 100));
      await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
      await interactionHandler.onDocumentMouseUp(pointer("pointerup", 101, 101));
    }

    expect(received().onDrawingModeRelationclass).toEqual([0]);
    expect(received().onSimulationMode).toEqual([0]);
  });

  it("hands a right click to the mode, while a right drag only pans", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100, { button: 2 }));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 150, 100, { button: 2 }));
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100, { button: 2 }));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100, { button: 2 }));

    expect(received().onDrawingMode).toEqual([2]);
  });

  it("clicks nothing when a second pointer goes down meanwhile, as in a pinch", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100, { pointerId: 1 }));
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 200, 100, { pointerId: 2 }));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100, { pointerId: 1 }));
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 200, 100, { pointerId: 2 }));

    expect(received().onDrawingMode).toEqual([]);
  });

  it("clicks nothing for a pointer the browser cancelled", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    await interactionHandler.onDocumentMouseUp(pointer("pointercancel", 100, 100));

    expect(received().onDrawingMode).toEqual([]);
  });

  it("clicks nothing when the mode changed between press and release", async () => {
    await interactionHandler.onDocumentMouseDown(pointer("pointerdown", 100, 100));
    inMode(VIEW);
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100));

    expect(received().onDrawingMode).toEqual([]);
    expect(received().onViewMode).toEqual([]);
  });

  it("does nothing for a release with no press of its own", async () => {
    await interactionHandler.onDocumentMouseUp(pointer("pointerup", 100, 100));

    expect(received().onDrawingMode).toEqual([]);
  });
});

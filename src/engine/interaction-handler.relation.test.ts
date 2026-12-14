import { describe, it, expect, beforeEach, vi } from "vitest";
import * as THREE from "three";

/**
 * The click that closes a relation in DrawingModeRelationClass, and only that click.
 *
 * Two ways a relation used to be saved and never seen: one ending on the object it
 * starts on (the animator has no second object to route to), and one whose last routing
 * frame missed the short window after the click, so its line kept ending at the pointer.
 *
 * Also the click on empty space while a relation is drawn, which adds a bendpoint: a
 * relation class need not have a bendpoint class, and the click used to throw for one
 * that has none.
 */

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RELATION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const RELATIONCLASS = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const fakeGlobal = vi.hoisted(() => ({
  globalObject: {
    dragObjects: [] as unknown[],
    relationObjects: [] as unknown[],
    raycaster: { intersectObjects: vi.fn(() => [] as unknown[]) },
    autoSave: false,
    objectScaled: false,
    render: false,
    // vi.hoisted runs before the imports, so no THREE here: the handler only clones it.
    mousePointer3d: { uuid: "pointer", position: { clone: () => ({ x: 1, y: 2, z: 0 }) } },
    doSceneInstancePatch: true,
  },
}));
vi.mock("@/engine/global-definition", () => fakeGlobal);

const mocks = vi.hoisted(() => ({
  globalStateObject: {
    stateNames: ["SelectionMode", "ViewMode", "DrawingMode", "DrawingModeRelationClass", "SimulationMode"],
    getState: vi.fn(() => "DrawingModeRelationClass"),
    setState: vi.fn(),
    activeStateLine: undefined as { uuid: string } | undefined,
  },
  globalRelationclassObject: {
    getSelectedRelationClass: vi.fn(() => "Flow"),
    // The armed relation class, as the palette keeps it: by uuid.
    getSelectedRelationClassUUID: vi.fn((): string => mocks.globalRelationclassObject.relationClassUUID[0]),
    relationClassNames: ["Flow"],
    relationClassGeometry: ["async function vizRep(gc) {}"],
    relationClassUUID: [] as string[],
  },
  scene: { class_instances: [] as unknown[], relationclasses_instances: [] as any[] },
  instanceCreationHandler: {
    create_UUID: vi.fn(() => "role-uuid"),
    addLastLinePoint: vi.fn(),
    addPointToClassInstance: vi.fn((relation: any, object: { uuid: string }) => relation.line_points.push({ UUID: object.uuid })),
    createRoleInstance: vi.fn(async () => ({ uuid: "role-uuid" })),
    createBendpointInstance: vi.fn(async () => ({ uuid: "bendpoint" })),
    addLinePoint: vi.fn((_line: unknown, _position: unknown, object: { uuid: string }) => object),
  },
  metaUtility: {
    parseMetaFunction: vi.fn(async () => async () => undefined),
    getTabContextSceneType: vi.fn(async () => ({ relationclasses: [{ uuid: RELATIONCLASS, name: "Flow", bendpoint: null as string | null }] })),
    getMetaRelationclass: vi.fn(async () => ({ uuid: RELATIONCLASS, name: "Flow", bendpoint: null as string | null })),
    getMetaClass: vi.fn(async (uuid: string) => ({ uuid, geometry: "async function vizRep(gc) {}" })),
  },
  consistencyChecker: { checkEndPoint: vi.fn(() => true) },
  logger: { log: vi.fn(), notify: vi.fn(), error: vi.fn() },
}));
vi.mock("@/engine/global-state-object", () => ({ globalStateObject: mocks.globalStateObject }));
vi.mock("@/engine/global-relationclass-object", () => ({ globalRelationclassObject: mocks.globalRelationclassObject }));
vi.mock("@/engine/instance-creation-handler", () => ({ instanceCreationHandler: mocks.instanceCreationHandler }));
vi.mock("@/engine/consistency-checker", () => ({ consistencyChecker: mocks.consistencyChecker }));
vi.mock("@/resources/services/logger", () => ({ logger: mocks.logger }));
vi.mock("@/resources/services/instance-utility", () => ({
  instanceUtility: {
    getTabContextSceneInstance: vi.fn(async () => mocks.scene),
    getAllPortInstancesOfTabContext: vi.fn(async () => []),
  },
}));
vi.mock("@/resources/services/meta-utility", () => ({ metaUtility: mocks.metaUtility }));
vi.mock("@/resources/collaboration/local-change-publisher", () => ({ publishLocalChange: vi.fn() }));

// The rest of the engine graph the handler pulls in, stubbed to inert objects.
vi.mock("@/engine/global-class-object", () => ({ globalClassObject: { getSelectedClass: vi.fn() } }));
vi.mock("@/engine/global-selected-object", () => ({
  globalSelectedObject: { setObject: vi.fn(), getObject: vi.fn(), removeObject: vi.fn() },
}));
vi.mock("@/engine/ray-helper", () => ({ rayHelper: { shootRay: vi.fn() } }));
vi.mock("@/engine/graphic-context", () => ({ graphicContext: {}, GraphicContext: class {} }));
vi.mock("@/engine/deletion-handler", () => ({ deletionHandler: {} }));
vi.mock("@/resources/services/simulation-utility", () => ({ simulationUtility: {} }));

const { interactionHandler } = await import("@/engine/interaction-handler");
const { eventBus } = await import("@/resources/services/event-bus");

/** The relation being drawn, its line so far, and a left click on the object `target`. */
function drawing(linePoints: string[], target: string) {
  const relation: any = { uuid: RELATION, uuid_relationclass: RELATIONCLASS, name: "Flow", line_points: linePoints.map((uuid) => ({ UUID: uuid })) };
  mocks.scene.class_instances = [{ uuid: A }, { uuid: B }];
  mocks.scene.relationclasses_instances = [relation];
  mocks.globalStateObject.activeStateLine = { uuid: RELATION };
  const object = new THREE.Mesh();
  object.uuid = target;
  fakeGlobal.globalObject.raycaster.intersectObjects.mockReturnValue([{ object, point: new THREE.Vector3() }]);
  (interactionHandler as unknown as { clickedButton: number }).clickedButton = 0;
  return relation;
}

describe("interaction-handler: the click that closes a relation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.globalRelationclassObject.relationClassUUID = [RELATIONCLASS];
    fakeGlobal.globalObject.objectScaled = false;
    fakeGlobal.globalObject.render = false;
  });

  it("refuses to end on the object it starts on, and keeps drawing", async () => {
    const relation = drawing([A, "pointer"], A);

    await interactionHandler.onDrawingModeRelationclass();

    expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining("cannot end on the object it starts on"));
    expect(relation.role_instance_to).toBeUndefined();
    expect(mocks.instanceCreationHandler.addLastLinePoint).not.toHaveBeenCalled();
    expect(mocks.globalStateObject.activeStateLine).toEqual({ uuid: RELATION });
  });

  it("lets a relation return to its start through a bendpoint, which gives it a line", async () => {
    const relation = drawing([A, "bendpoint", "pointer"], A);

    await interactionHandler.onDrawingModeRelationclass();

    expect(relation.role_instance_to).toBeDefined();
    expect(relation.line_points.map((point: { UUID: string }) => point.UUID)).toEqual([A, "bendpoint", A]);
  });

  it("closes on another object and has the next frame route its line", async () => {
    const relation = drawing([A, "pointer"], B);

    await interactionHandler.onDrawingModeRelationclass();

    expect(relation.role_instance_to).toBeDefined();
    expect(relation.line_points.map((point: { UUID: string }) => point.UUID)).toEqual([A, B]);
    expect(fakeGlobal.globalObject.objectScaled).toBe(true);
    expect(fakeGlobal.globalObject.render).toBe(true);
  });

  // A vizRep that draws from its relations has to see the new one.
  it("has the instances the finished relation connects redrawn", async () => {
    const relation = drawing([A, "pointer"], B);
    const received: unknown[] = [];
    const sub = eventBus.subscribe("checkForVizRepUpdateByRelationInstance", (payload) => received.push(payload));

    await interactionHandler.onDrawingModeRelationclass();
    sub.dispose();

    expect(received).toEqual([relation]);
  });

  it("redraws nothing for a click that does not finish the relation", async () => {
    drawing([A, "pointer"], A);
    const received: unknown[] = [];
    const sub = eventBus.subscribe("checkForVizRepUpdateByRelationInstance", (payload) => received.push(payload));

    await interactionHandler.onDrawingModeRelationclass();
    sub.dispose();

    expect(received).toEqual([]);
  });
});

/** The relation being drawn, its line so far, and a left click on empty space. */
function drawingIntoEmptySpace(linePoints: string[]) {
  const relation = drawing(linePoints, A);
  fakeGlobal.globalObject.raycaster.intersectObjects.mockReturnValue([]);
  fakeGlobal.globalObject.dragObjects = [{ uuid: "bendpoint" }];
  return relation;
}

/** Whether the relation class behind the palette entry and the line has a bendpoint class. */
function withBendpointClass(bendpoint: string | null) {
  mocks.metaUtility.getTabContextSceneType.mockResolvedValue({ relationclasses: [{ uuid: RELATIONCLASS, name: "Flow", bendpoint }] });
  mocks.metaUtility.getMetaRelationclass.mockResolvedValue({ uuid: RELATIONCLASS, name: "Flow", bendpoint });
}

describe("interaction-handler: a click on empty space while a relation is drawn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.globalRelationclassObject.relationClassUUID = [RELATIONCLASS];
    fakeGlobal.globalObject.autoSave = true;
    fakeGlobal.globalObject.doSceneInstancePatch = true;
  });

  it("adds a bendpoint to the line where the relation class has a bendpoint class", async () => {
    withBendpointClass("bendpoint-class");
    const relation = drawingIntoEmptySpace([A, "pointer"]);

    await interactionHandler.onDrawingModeRelationclass();

    expect(mocks.instanceCreationHandler.createBendpointInstance).toHaveBeenCalledWith(1, 2, 0, "async function vizRep(gc) {}", "bendpoint-class");
    expect(relation.line_points.map((point: { UUID: string }) => point.UUID)).toEqual([A, "bendpoint", "pointer"]);
  });

  it("only says how to go on where it has none, and keeps the line in creation", async () => {
    withBendpointClass(null);
    const relation = drawingIntoEmptySpace([A, "pointer"]);

    await interactionHandler.onDrawingModeRelationclass();

    expect(mocks.logger.notify).toHaveBeenCalledWith("Flow has no bendpoints: click an object to end it.", "info");
    expect(mocks.instanceCreationHandler.createBendpointInstance).not.toHaveBeenCalled();
    expect(relation.line_points.map((point: { UUID: string }) => point.UUID)).toEqual([A, "pointer"]);
    expect(mocks.globalStateObject.activeStateLine).toEqual({ uuid: RELATION });
    // Nothing was drawn, so the auto-save is not held back for it.
    expect(fakeGlobal.globalObject.doSceneInstancePatch).toBe(true);
  });

  it("suggests a bendpoint for a relation back to its start only where one can be added", async () => {
    withBendpointClass(null);
    drawing([A, "pointer"], A);
    await interactionHandler.onDrawingModeRelationclass();

    withBendpointClass("bendpoint-class");
    drawing([A, "pointer"], A);
    await interactionHandler.onDrawingModeRelationclass();

    expect(mocks.logger.error.mock.calls).toEqual([
      ["A relation cannot end on the object it starts on."],
      ["A relation cannot end on the object it starts on. Click empty space first to add a bendpoint."],
    ]);
  });
});

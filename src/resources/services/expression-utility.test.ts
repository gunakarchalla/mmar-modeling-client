// P3 unit tests for expression-utility (plan §7: "expression utility against
// fixture instances"). This transitively exercises instance-utility's lookups too.
//
// global-definition is faked (see snapshot-service.test.ts for why); the gds
// instances are REAL and revived via fromJS, which is the whole point — the
// modeling client's expression helpers branch on `instanceof ClassInstance /
// RelationclassInstance`, so the fixtures must carry real class identity.
import { describe, it, expect, beforeEach, vi } from "vitest";
import * as THREE from "three";
import { SceneInstance, ClassInstance, RelationclassInstance, PortInstance } from "@gds";

const mocks = vi.hoisted(() => ({
  globalObject: {} as any,
  loadAllSceneInstances: vi.fn(async () => undefined),
  deletionHandler: {
    deleteClassInstance: vi.fn(async (_instance: unknown): Promise<void> => undefined),
    deleteRelationclassInstance: vi.fn(async (_instance: unknown): Promise<void> => undefined),
  },
}));

vi.mock("@/engine/global-definition", () => ({ globalObject: mocks.globalObject }));
vi.mock("./scene-tree-service", () => ({ loadAllSceneInstances: mocks.loadAllSceneInstances }));
// The real handler drives graphic-context and the backend; what is tested here is the
// decision to call it, and what deleteInstanceByUUID does around the call.
vi.mock("@/engine/deletion-handler", () => ({ deletionHandler: mocks.deletionHandler }));

import { expressionUtility } from "./expression-utility";
import { eventBus } from "./event-bus";
import { globalStateObject } from "@/engine/global-state-object";
import { useLogStore } from "@/resources/store/logStore";

// A tiny model: class A --R--> class B, where A carries a "label" attribute.
function buildSceneInstance(): SceneInstance {
  return SceneInstance.fromJS({
    uuid: "scene-1",
    name: "Demo Scene",
    uuid_scene_type: "st-1",
    class_instances: [
      {
        uuid: "A",
        uuid_class: "metaA",
        attribute_instance: [
          { uuid: "ai-A", uuid_attribute: "attr-1", name: "label", value: "hello" },
        ],
        port_instance: [],
      },
      { uuid: "B", uuid_class: "metaB", attribute_instance: [], port_instance: [] },
    ],
    relationclasses_instances: [
      {
        uuid: "R",
        uuid_relationclass: "metaR",
        attribute_instance: [],
        port_instance: [],
        line_points: [],
        role_instance_from: { uuid: "rf", uuid_has_reference_class_instance: "A" },
        role_instance_to: { uuid: "rt", uuid_has_reference_class_instance: "B" },
      },
    ],
    role_instances: [],
    attribute_instances: [],
    port_instances: [],
  }) as SceneInstance;
}

beforeEach(() => {
  const sceneInstance = buildSceneInstance();
  Object.assign(mocks.globalObject, {
    selectedTab: 0,
    tabContext: [
      {
        sceneType: {},
        sceneInstance,
        threeScene: {},
        contextDragObjects: [],
        isShared: false,
      },
    ],
    // getAllSceneInstancesFromLocal walks sceneTree -> children.
    sceneTree: [{ children: [sceneInstance] }],
    current_class_instance: sceneInstance.class_instances[0], // A
    current_port_instance: undefined,
    readyForVizRepUpdate: true,
  });
});

describe("ExpressionUtility — vizrep helper API over fixture instances", () => {
  it("getClassInstancesByMetaUUID filters by meta class (instanceof ClassInstance)", async () => {
    const result = await expressionUtility.getClassInstancesByMetaUUID("metaA");
    expect(result).toHaveLength(1);
    expect(result[0].uuid).toBe("A");
    expect(result[0]).toBeInstanceOf(ClassInstance);
  });

  it("getClassInstancesByMetaUUID matches relation classes by uuid_relationclass", async () => {
    const result = await expressionUtility.getClassInstancesByMetaUUID("metaR");
    expect(result).toHaveLength(1);
    expect(result[0].uuid).toBe("R");
    expect(result[0]).toBeInstanceOf(RelationclassInstance);
  });

  it("attrval reads the attribute value from the current class instance", async () => {
    expect(await expressionUtility.attrval("attr-1")).toBe("hello");
    expect(await expressionUtility.attrvalByName("label")).toBe("hello");
  });

  it("getSource/DestinationByRelInstanceUUID resolve the relation endpoints", async () => {
    const source = await expressionUtility.getSourceByRelInstanceUUID("R");
    const destination = await expressionUtility.getDestinationByRelInstanceUUID("R");
    expect(source).toBeInstanceOf(ClassInstance);
    expect(source!.uuid).toBe("A");
    expect(destination).toBeInstanceOf(ClassInstance);
    expect(destination!.uuid).toBe("B");
  });

  it("getIncoming/OutgoingRelationsByInstanceUUID walk the role instances", async () => {
    const outgoingA = await expressionUtility.getOutgoingRelationsByInstanceUUID("A");
    const incomingB = await expressionUtility.getIncomingRelationsByInstanceUUID("B");
    expect(outgoingA).toHaveLength(1);
    expect(outgoingA[0].uuid).toBe("R");
    expect(incomingB).toHaveLength(1);
    expect(incomingB[0].uuid).toBe("R");
    // A is a source but not a destination -> not "connected" (needs both).
    expect(await expressionUtility.isConnected("A")).toBe(false);
  });
});

describe("ExpressionUtility — calls for procedures", () => {
  it("log writes to the log window only, defaulting to an info line", () => {
    useLogStore.setState({ logArray: [], snackbar: { open: false, message: "", severity: "info" } });
    expressionUtility.log("Project length: 12 days");
    expressionUtility.log("Unsatisfiable", "error");

    const [newest, oldest] = useLogStore.getState().logArray;
    expect(oldest).toMatchObject({ value: "Project length: 12 days", status: "info" });
    expect(newest).toMatchObject({ value: "Unsatisfiable", status: "error" });
    expect(useLogStore.getState().snackbar.open).toBe(false);
  });

  it("notify shows the snackbar only, with its severity, defaulting to info", () => {
    useLogStore.setState({ logArray: [], snackbar: { open: false, message: "", severity: "info" } });

    expressionUtility.notify("Relation deleted: longer than 10", "warning");
    expect(useLogStore.getState().snackbar).toEqual({ open: true, message: "Relation deleted: longer than 10", severity: "warning" });

    expressionUtility.notify("Saved");
    expect(useLogStore.getState().snackbar.severity).toBe("info");
    expect(useLogStore.getState().logArray).toEqual([]);
  });

  it("notify shows an unknown severity as info", () => {
    expressionUtility.notify("Hello", "loud");

    expect(useLogStore.getState().snackbar).toMatchObject({ message: "Hello", severity: "info" });
  });

  it("loadAllSceneInstances fills the local tree on demand", async () => {
    await expressionUtility.loadAllSceneInstances();
    expect(mocks.loadAllSceneInstances).toHaveBeenCalledTimes(1);
  });

  it("getInstanceByUUID reaches an instance with no relations, class included", async () => {
    const lonely = await expressionUtility.getInstanceByUUID("B");
    expect(lonely).toBeInstanceOf(ClassInstance);
    expect((lonely as ClassInstance).uuid_class).toBe("metaB");
  });

  it("getInstanceByUUID finds nothing for an unknown uuid", async () => {
    expect(await expressionUtility.getInstanceByUUID("gone")).toBeNull();
  });
});

describe("ExpressionUtility — helpers for reading related instances and tables", () => {
  beforeEach(() => {
    const scene = mocks.globalObject.tabContext[0].sceneInstance as SceneInstance;
    const revived = SceneInstance.fromJS({
      uuid: "extra",
      uuid_scene_type: "st-1",
      class_instances: [
        { uuid: "C", uuid_class: "metaA", attribute_instance: [], port_instance: [] },
        { uuid: "D", uuid_class: "metaB", attribute_instance: [], port_instance: [{ uuid: "P", uuid_port: "metaP", attribute_instances: [] }] },
      ],
      relationclasses_instances: [
        // A to a port of D, through another relation class
        { uuid: "R2", uuid_relationclass: "metaR2", attribute_instance: [], line_points: [], role_instance_from: { uuid: "r2f", uuid_has_reference_class_instance: "A" }, role_instance_to: { uuid: "r2t", uuid_has_reference_port_instance: "P" } },
        // a second relation from C to B, and one still being drawn from C
        { uuid: "R3", uuid_relationclass: "metaR", attribute_instance: [], line_points: [], role_instance_from: { uuid: "r3f", uuid_has_reference_class_instance: "C" }, role_instance_to: { uuid: "r3t", uuid_has_reference_class_instance: "B" } },
        { uuid: "R4", uuid_relationclass: "metaR", attribute_instance: [], line_points: [], role_instance_from: { uuid: "r4f", uuid_has_reference_class_instance: "C" } },
      ],
      port_instances: [],
      attribute_instances: [],
    }) as SceneInstance;
    scene.class_instances.push(...revived.class_instances);
    scene.relationclasses_instances.push(...revived.relationclasses_instances);

    scene.class_instances[0].attribute_instance.push(
      ...(SceneInstance.fromJS({
        uuid: "tmp",
        class_instances: [
          {
            uuid: "tmp-class",
            attribute_instance: [
              {
                uuid: "table",
                uuid_attribute: "meta-table",
                name: "Steps",
                value: "",
                assigned_uuid_class_instance: "A",
                table_attributes: [
                  { uuid: "c00", uuid_attribute: "col-product", name: "Product", table_row: 0, table_attribute_reference: "table", value: "name of B", role_instance_from: { uuid: "ref", uuid_has_reference_class_instance: "B" } },
                  { uuid: "c01", uuid_attribute: "col-note", name: "Note", table_row: 0, table_attribute_reference: "table", value: "first" },
                  { uuid: "c11", uuid_attribute: "col-note", name: "Note", table_row: 1, table_attribute_reference: "table", value: "second" },
                ],
              },
            ],
          },
        ],
      }) as SceneInstance).class_instances[0].attribute_instance,
    );
  });

  const uuids = (instances: { uuid: string }[]) => instances.map((instance) => instance.uuid);

  it("getDestinationsByInstanceUUID lists what an instance's relations lead to, ports included", async () => {
    expect(uuids(await expressionUtility.getDestinationsByInstanceUUID("A"))).toEqual(["B", "P"]);
    expect(uuids(await expressionUtility.getDestinationsByInstanceUUID("A", "metaR"))).toEqual(["B"]);
    expect(uuids(await expressionUtility.getDestinationsByInstanceUUID("A", ["metaR2"]))).toEqual(["P"]);
  });

  it("getSourcesByInstanceUUID lists where the relations ending at an instance start, each once", async () => {
    expect(uuids(await expressionUtility.getSourcesByInstanceUUID("B"))).toEqual(["A", "C"]);
    expect(uuids(await expressionUtility.getSourcesByInstanceUUID("P"))).toEqual(["A"]);
    // R4 is still being drawn: it has no "to" end, so it leads nowhere.
    expect(uuids(await expressionUtility.getDestinationsByInstanceUUID("C"))).toEqual(["B"]);
  });

  it("getTableRows reads the rows of a table, each cell under its column's name and uuid", async () => {
    const rows = await expressionUtility.getTableRows("A", "meta-table");

    expect(rows).toHaveLength(2);
    expect(rows[0].Product.value).toBe("name of B");
    expect(rows[0]["col-product"]).toBe(rows[0].Product);
    expect(rows[1].Note.value).toBe("second");
    expect(rows[1].Product).toBeUndefined();
    expect(await expressionUtility.getTableRows("A", "no-such-attribute")).toEqual([]);
  });

  it("getReference resolves what a reference cell points at", async () => {
    const [row] = await expressionUtility.getTableRows("A", "meta-table");

    expect((await expressionUtility.getReference(row.Product))?.uuid).toBe("B");
    expect(await expressionUtility.getReference(row.Note)).toBeUndefined();
  });

  it("attrvalByNameAndInst reads another instance's attribute by name", async () => {
    expect(await expressionUtility.attrvalByNameAndInst("label", "A")).toBe("hello");
    expect(await expressionUtility.attrvalByNameAndInst("no such name", "A")).toBeUndefined();
  });

  it("self is undefined outside a vizRep", async () => {
    expect(await expressionUtility.self()).toBeUndefined();
  });
});

/**
 * The transform setters place a class or port instance's drawn object and leave the rest
 * (storing, syncing, line routing) to the render loop; they check nothing about drags,
 * which is `getTransformState`'s job.
 */
describe("ExpressionUtility — transform setters and getTransformState", () => {
  let objectA: THREE.Mesh;
  let label: THREE.Object3D;
  let port: THREE.Mesh;
  let line: THREE.Object3D;

  beforeEach(() => {
    const scene = new THREE.Scene();
    objectA = new THREE.Mesh();
    objectA.uuid = "A";
    label = new THREE.Object3D();
    port = new THREE.Mesh();
    port.uuid = "P";
    port.scale.set(3, 3, 3); // as the port's own setScale left it
    objectA.add(label, port);
    line = new THREE.Object3D();
    line.uuid = "R";
    scene.add(objectA, line);

    const sceneInstance = mocks.globalObject.tabContext[0].sceneInstance as SceneInstance;
    sceneInstance.class_instances[0].port_instance.push(PortInstance.fromJS({ uuid: "P", uuid_port: "metaP" }) as PortInstance);
    Object.assign(mocks.globalObject, { scene, render: false, transformControls: undefined, sharedDocServiceRef: null, camera: undefined });
  });

  it("setPositionByInstanceUUID moves the instance's object and asks for a frame", async () => {
    await expressionUtility.setPositionByInstanceUUID("A", 1, 2, 3);

    expect(objectA.position.toArray()).toEqual([1, 2, 3]);
    expect(mocks.globalObject.render).toBe(true);
  });

  it("accepts numbers held in strings, as attribute values are", async () => {
    await expressionUtility.setPositionByInstanceUUID("A", "4" as unknown as number, " -1.5 " as unknown as number, "0" as unknown as number);

    expect(objectA.position.toArray()).toEqual([4, -1.5, 0]);
  });

  it("moves a port too", async () => {
    await expressionUtility.setPositionByInstanceUUID("P", 0.5, 0, 0);

    expect(port.position.x).toBe(0.5);
  });

  it("setRotationByInstanceUUID sets a normalised quaternion", async () => {
    await expressionUtility.setRotationByInstanceUUID("A", 0, 0, 2, 2);

    expect(objectA.quaternion.z).toBeCloseTo(Math.SQRT1_2);
    expect(objectA.quaternion.w).toBeCloseTo(Math.SQRT1_2);
    expect(mocks.globalObject.render).toBe(true);
  });

  it("setRotationInDegreesByInstanceUUID turns by degrees about x, y and z, in that order", async () => {
    await expressionUtility.setRotationInDegreesByInstanceUUID("A", 0, 0, 90);

    expect(objectA.quaternion.z).toBeCloseTo(Math.SQRT1_2);
    expect(objectA.quaternion.w).toBeCloseTo(Math.SQRT1_2);
    expect(mocks.globalObject.render).toBe(true);

    await expressionUtility.setRotationInDegreesByInstanceUUID("A", "30" as unknown as number, 45, -60);

    const expected = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 6, Math.PI / 4, -Math.PI / 3, "XYZ"));
    expect(objectA.quaternion.angleTo(expected)).toBeCloseTo(0);
    await expect(expressionUtility.setRotationInDegreesByInstanceUUID("A", 0, 0, "ninety" as unknown as number)).rejects.toThrow("setRotationInDegreesByInstanceUUID");
  });

  it("setScaleByInstanceUUID keeps labels at their size and leaves ports to their own scale", async () => {
    await expressionUtility.setScaleByInstanceUUID("A", 2, 4, 1);

    expect(objectA.scale.toArray()).toEqual([2, 4, 1]);
    expect(label.scale.toArray()).toEqual([0.5, 0.25, 1]);
    expect(port.scale.toArray()).toEqual([3, 3, 3]);
    expect(mocks.globalObject.render).toBe(true);
  });

  it("leaves relations and missing instances alone", async () => {
    await expressionUtility.setPositionByInstanceUUID("R", 9, 9, 9);
    await expressionUtility.setPositionByInstanceUUID("deleted-meanwhile", 9, 9, 9);

    expect(line.position.toArray()).toEqual([0, 0, 0]);
    expect(mocks.globalObject.render).toBe(false);
  });

  it("refuses values that are not numbers, and a scale factor of 0, naming the call", async () => {
    await expect(expressionUtility.setPositionByInstanceUUID("A", 1, undefined as unknown as number, 3)).rejects.toThrow("setPositionByInstanceUUID");
    await expect(expressionUtility.setRotationByInstanceUUID("A", 0, 0, 0, "" as unknown as number)).rejects.toThrow("setRotationByInstanceUUID");
    await expect(expressionUtility.setScaleByInstanceUUID("A", 1, 0, 1)).rejects.toThrow("setScaleByInstanceUUID");

    expect(objectA.position.toArray()).toEqual([0, 0, 0]);
    expect(objectA.scale.toArray()).toEqual([1, 1, 1]);
  });

  it("does not check for a drag: that is getTransformState's job", async () => {
    mocks.globalObject.transformControls = { dragging: true, object: objectA, mode: "translate" };

    expect(await expressionUtility.getTransformState("A")).toEqual({ moving: true, rotating: false, scaling: false });
    expect(await expressionUtility.getTransformState("B")).toEqual({ moving: false, rotating: false, scaling: false });
    await expressionUtility.setPositionByInstanceUUID("A", 5, 0, 0);
    expect(objectA.position.x).toBe(5);
  });
});

describe("ExpressionUtility — deleteInstanceByUUID", () => {
  // What the deletion does to the selection and to a relation being drawn is the
  // deletion handler's (deletion-handler.test.ts); here, the decision to call it.
  let recorded: string[];
  let subscription: { dispose: () => void } | undefined;

  beforeEach(() => {
    mocks.deletionHandler.deleteClassInstance.mockClear();
    mocks.deletionHandler.deleteRelationclassInstance.mockClear();
    Object.assign(mocks.globalObject, {
      render: false,
      currentTabAccess: null,
      sharedDocServiceRef: null,
      camera: undefined,
      transformControls: { dragging: false, object: undefined, mode: "translate" },
    });
    globalStateObject.activeState = globalStateObject.stateNames[0];
    globalStateObject.activeStateLine = undefined;

    recorded = [];
    subscription?.dispose();
    subscription = eventBus.subscribe("historyRecord", (payload) => recorded.push(payload.label));
  });

  it("deletes a relation instance through the relation path and records one undo step", async () => {
    const relation = mocks.globalObject.tabContext[0].sceneInstance.relationclasses_instances[0];

    expect(await expressionUtility.deleteInstanceByUUID("R")).toBe(true);

    expect(mocks.deletionHandler.deleteRelationclassInstance).toHaveBeenCalledWith(relation);
    expect(mocks.deletionHandler.deleteClassInstance).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);
    expect(mocks.globalObject.render).toBe(true);
  });

  it("deletes a class instance through the class path", async () => {
    const classA = mocks.globalObject.tabContext[0].sceneInstance.class_instances[0];

    expect(await expressionUtility.deleteInstanceByUUID("A")).toBe(true);

    expect(mocks.deletionHandler.deleteClassInstance).toHaveBeenCalledWith(classA);
    expect(mocks.deletionHandler.deleteRelationclassInstance).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);
  });

  it("answers false for an instance the open scene does not hold, and for a port", async () => {
    const sceneInstance = mocks.globalObject.tabContext[0].sceneInstance as SceneInstance;
    sceneInstance.class_instances[0].port_instance.push(PortInstance.fromJS({ uuid: "P", uuid_port: "metaP" }) as PortInstance);

    expect(await expressionUtility.deleteInstanceByUUID("deleted-meanwhile")).toBe(false);
    expect(await expressionUtility.deleteInstanceByUUID("P")).toBe(false);

    expect(mocks.deletionHandler.deleteClassInstance).not.toHaveBeenCalled();
    expect(mocks.deletionHandler.deleteRelationclassInstance).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(0);
  });

  it("refuses in a shared scene the user may only read, as while it is offline", async () => {
    mocks.globalObject.currentTabAccess = "read";

    expect(await expressionUtility.deleteInstanceByUUID("R")).toBe(false);

    expect(mocks.deletionHandler.deleteRelationclassInstance).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(0);
  });

  it("deletes in a shared scene the user may edit", async () => {
    mocks.globalObject.currentTabAccess = "edit";

    expect(await expressionUtility.deleteInstanceByUUID("R")).toBe(true);
  });

  it("does not wait for a drag or for a relation being drawn: when to delete is the caller's decision", async () => {
    mocks.globalObject.transformControls.dragging = true;
    mocks.globalObject.transformControls.object = { uuid: "B" };
    globalStateObject.activeState = globalStateObject.stateNames[3];
    globalStateObject.activeStateLine = {} as never;

    expect(await expressionUtility.deleteInstanceByUUID("A")).toBe(true);
    expect(await expressionUtility.deleteInstanceByUUID("R")).toBe(true);
  });
});

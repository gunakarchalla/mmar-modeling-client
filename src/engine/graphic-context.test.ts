// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import * as THREE from "three";
import { Text } from "troika-three-text";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { ClassInstance, PortInstance, RelationclassInstance } from "@gds";

/**
 * P4 headless vizRep-evaluation tests (plan §9 P4 "Verify").
 *
 * `@/engine/global-definition` is mocked with a plain mutable fake (the P3 test
 * pattern): importing the real one constructs a WebGLRenderer + OrbitControls at
 * module scope, which needs a real GPU context. Everything else is REAL — a real
 * THREE.Scene, real geometries, the real `new Function(...)` vizRep eval through
 * metaUtility.parseMetaFunction, and real gds ClassInstances (built via `fromJS`
 * so `instanceof` works — see P3's class-transformer discovery).
 *
 * jsdom is required: troika-three-text's `Text` touches DOM/canvas APIs on sync().
 */

const fakeGlobal = vi.hoisted(() => ({
  globalObject: {
    scene: null as unknown as THREE.Scene,
    dragObjects: [] as THREE.Mesh[],
    buttonObjects: [] as THREE.Mesh[],
    updateLinesArray: [] as unknown[],
    current_class_instance: null as unknown,
    current_port_instance: null as unknown,
    readyForVizRepUpdate: true,
    selectedTab: 0,
    tabContext: [] as unknown[],
    render: false,
    // Stands in for three's TransformControls: deleteObject has to let go of a
    // gizmo pointed at anything it is about to unparent.
    transformControls: {
      object: undefined as THREE.Object3D | undefined,
      detach() {
        this.object = undefined;
      },
    },
  },
}));

vi.mock("@/engine/global-definition", () => fakeGlobal);

// The gc maps three.js object uuids onto the class-instance uuid being drawn.
const CURRENT_UUID = "11111111-1111-4111-8111-111111111111";
vi.mock("@/resources/services/instance-utility", () => ({
  instanceUtility: {
    get_current_class_instance_uuid: vi.fn(async () => CURRENT_UUID),
    getAnyInstance: vi.fn(async () => undefined),
  },
}));

const { graphicContext } = await import("@/engine/graphic-context");
const { vizRepReads, readKeys } = await import("@/engine/vizrep-reads");
const { expressionUtility } = await import("@/resources/services/expression-utility");

/** A real vizRep pulled from the live demo metamodel: e3-Value Model -> class "e3-Value_bendpoint". */
const REAL_BENDPOINT_VIZREP = `/** @param {GraphicContext} gc */
 async function vizRep(gc) { await gc.graphic_sphere(0.05, 10, 10, 'black');}`;

/** Exercises the primitive + label + button surface a class vizRep typically uses. */
const CUBE_WITH_LABEL_VIZREP = `async function vizRep(gc) {
  const box = await gc.graphic_cube(1, 1, 1, 'red');
  await gc.graphic_text(0.5, 0.2, 0, 0.1, 'black', 'hello', 'x_rel', 'y_rel', 'z_rel');
  const btn = await gc.graphic_cube(0.2, 0.2, 0.2, 'blue');
  await gc.graphic_button(btn, 'someExpression');
  return box;
}`;

function makeClassInstance(uuid = CURRENT_UUID): ClassInstance {
  return ClassInstance.fromJS({
    uuid,
    name: "test-instance",
    uuid_class: "22222222-2222-4222-8222-222222222222",
    coordinates_2d: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    custom_variables: {},
    attribute_instances: [],
    port_instances: [],
  }) as ClassInstance;
}

beforeEach(async () => {
  fakeGlobal.globalObject.scene = new THREE.Scene();
  fakeGlobal.globalObject.dragObjects = [];
  fakeGlobal.globalObject.buttonObjects = [];
  fakeGlobal.globalObject.updateLinesArray = [];
  fakeGlobal.globalObject.current_class_instance = null;
  fakeGlobal.globalObject.current_port_instance = null;
  fakeGlobal.globalObject.transformControls.object = undefined;
  await graphicContext.resetInstance();
  graphicContext.custom_variables = {};
});

describe("runVizRepFunction", () => {
  it("evaluates a real vizRep string from the demo metamodel into a mesh", async () => {
    await graphicContext.runVizRepFunction(REAL_BENDPOINT_VIZREP);

    const produced = Object.values(graphicContext.object3D) as THREE.Mesh[];
    expect(produced).toHaveLength(1);
    expect(produced[0].geometry.type).toBe("SphereGeometry");
  });

  it("collects primitives, labels and buttons into their separate gc buckets", async () => {
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);

    // The button was moved out of object3D and into button3D by graphic_button.
    expect(Object.values(graphicContext.object3D)).toHaveLength(1);
    expect(Object.values(graphicContext.button3D)).toHaveLength(1);
    expect(Object.values(graphicContext.labels)).toHaveLength(1);

    const button = Object.values(graphicContext.button3D)[0] as THREE.Mesh;
    expect(button.userData.isButton).toBe(true);
    expect(button.userData.expression).toBe("someExpression");

    // troika `Text` is a Mesh subclass; `text` lives on the subclass.
    const label = Object.values(graphicContext.labels)[0] as Text;
    expect(label.text).toBe("hello");
    // graphic_text seeds the positional custom_variables the label is placed by.
    expect(label.userData.custom_variables.x_rel.value).toBe(0.5);
    expect(label.userData.custom_variables.rw.value).toBe(1);
  });
});

describe("runVizRepFunction — tracking what the vizRep reads", () => {
  const READING_VIZREP = `async function vizRep(gc) {
    await gc.setVariable('drawn', (await gc.expression.self()).uuid, false);
    await gc.dynval('meta-attr', 'other-instance');
  }`;

  beforeEach(() => vizRepReads.clear());

  it("records the reads of the instance it is given, and answers self() with it", async () => {
    await graphicContext.runVizRepFunction(READING_VIZREP, makeClassInstance());

    expect(graphicContext.custom_variables.drawn.value).toBe(CURRENT_UUID);
    expect(vizRepReads.readers([readKeys.attribute("other-instance", "meta-attr")])).toEqual(new Set([CURRENT_UUID]));
  });

  it("hands the plain expression API back afterwards, also when the vizRep throws", async () => {
    await expect(graphicContext.runVizRepFunction(`async function vizRep(gc) { throw new Error("boom"); }`, makeClassInstance())).rejects.toThrow("boom");

    expect((graphicContext as unknown as { expression: unknown }).expression).toBe(expressionUtility);
    expect(vizRepReads.hasRecord(CURRENT_UUID)).toBe(true);
  });

  it("records nothing when it is not told which instance it draws", async () => {
    await graphicContext.runVizRepFunction(`async function vizRep(gc) { await gc.dynval('meta-attr', 'other-instance'); }`);

    expect(vizRepReads.readers([readKeys.attribute("other-instance", "meta-attr")]).size).toBe(0);
  });
});

describe("image textures", () => {
  const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

  // An image's pixels are sRGB. Unmarked, three takes them as linear and brightens them
  // again on output, which showed every image and icon washed out.
  it.each([
    ["graphic_plane", `async function vizRep(gc) { await gc.graphic_plane(1, 1, undefined, '${PIXEL}'); }`],
    ["graphic_cube", `async function vizRep(gc) { await gc.graphic_cube(1, 1, 1, undefined, '${PIXEL}'); }`],
  ])("marks a %s texture as sRGB", async (_primitive, vizRep) => {
    await graphicContext.runVizRepFunction(vizRep);

    const [mesh] = Object.values(graphicContext.object3D) as THREE.Mesh[];
    expect((mesh.material as THREE.MeshBasicMaterial).map!.colorSpace).toBe(THREE.SRGBColorSpace);
  });
});

describe("drawVizRep", () => {
  it("draws a class instance into the scene under the instance uuid", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;

    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(1, 2, 3), classInstance);

    // three.js object uuid is remapped onto the gds class-instance uuid — this
    // mapping is what lets the rest of the engine find meshes by instance uuid.
    expect(object.uuid).toBe(classInstance.uuid);
    expect(fakeGlobal.globalObject.scene.getObjectByProperty("uuid", classInstance.uuid)).toBe(object);
    expect(object.position.toArray()).toEqual([1, 2, 3]);

    // The mesh is draggable and its label is attached as a child.
    expect(fakeGlobal.globalObject.dragObjects).toContain(object);
    expect(object.userData.Label).toHaveLength(1);
    expect(object.children.some((c) => c.userData.isButton)).toBe(true);
    expect(fakeGlobal.globalObject.buttonObjects).toHaveLength(1);
  });

  // The offsets used to be dropped unless variable names came with them, which put every
  // such label at the centre of its object.
  it("places a label where graphic_text put it when no variable names come with it", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_cube(1, 1, 1, 'red');
      await gc.graphic_text(0.4, -0.2, 0.1, 0.1, 'black', 'hello');
    }`);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);

    expect((object.userData.Label[0] as THREE.Object3D).position.toArray()).toEqual([0.4, -0.2, 0.1]);
  });

  it("places a label by its stored variables when it has them", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);

    expect((object.userData.Label[0] as THREE.Object3D).position.toArray()).toEqual([0.5, 0.2, 0]);
  });

  it("resets the gc buckets after drawing so the next vizRep starts clean", async () => {
    const classInstance = makeClassInstance();
    await graphicContext.runVizRepFunction(REAL_BENDPOINT_VIZREP);
    await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);

    expect(Object.values(graphicContext.object3D)).toHaveLength(0);
    expect(Object.values(graphicContext.labels)).toHaveLength(0);
    expect(Object.values(graphicContext.button3D)).toHaveLength(0);
    expect(graphicContext.current_instance_object).toBeNull();
  });

  it("writes instance_adaptable variables back onto the class instance", async () => {
    const classInstance = makeClassInstance();
    await graphicContext.setVariable("width", 42, true);
    await graphicContext.runVizRepFunction(REAL_BENDPOINT_VIZREP);
    await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);

    const vars = classInstance.custom_variables as Record<string, { value: number }>;
    expect(vars.width.value).toBe(42);
  });
});

describe("deleteObject", () => {
  it("removes the mesh from the scene and from the drag/button arrays", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);

    await graphicContext.deleteObject(object);

    expect(fakeGlobal.globalObject.scene.getObjectByProperty("uuid", classInstance.uuid)).toBeUndefined();
    expect(fakeGlobal.globalObject.dragObjects).not.toContain(object);
    expect(fakeGlobal.globalObject.buttonObjects).toHaveLength(0);
  });

  // three's TransformControls dereferences `object.parent` on every frame and logs
  // "The attached 3D object must be a part of the scene graph" once that is null. A
  // delete is a chain of awaited HTTP calls, so the render loop draws many frames
  // between the removal and whatever detaches afterwards — the gizmo has to be let go
  // HERE, at the removal, or every one of those frames logs the error.
  it("detaches the transform gizmo from the object it removes", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);
    fakeGlobal.globalObject.transformControls.object = object;

    await graphicContext.deleteObject(object);

    expect(fakeGlobal.globalObject.transformControls.object).toBeUndefined();
  });

  // The gizmo is attached to whatever was picked, and a label or a port is a child of
  // the instance mesh rather than the mesh itself — deleting the instance orphans it
  // just the same, so the whole subtree has to be checked.
  it("detaches the gizmo when it holds a CHILD of the object being removed", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);
    const label = object.children[0];
    expect(label).toBeDefined();
    fakeGlobal.globalObject.transformControls.object = label;

    await graphicContext.deleteObject(object);

    expect(fakeGlobal.globalObject.transformControls.object).toBeUndefined();
  });

  it("leaves a gizmo attached to an unrelated object alone", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(0, 0, 0), classInstance);
    const other = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    fakeGlobal.globalObject.scene.add(other);
    fakeGlobal.globalObject.transformControls.object = other;

    await graphicContext.deleteObject(object);

    expect(fakeGlobal.globalObject.transformControls.object).toBe(other);
  });

  // A mesh the scene no longer holds still has to release its buffers; `object.parent!`
  // threw here, which aborted the rest of the delete cascade.
  it("tolerates an object that is already out of the scene graph", async () => {
    const orphan = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));

    await expect(graphicContext.deleteObject(orphan)).resolves.toBeUndefined();
  });
});

/**
 * Minimal glTF holding one triangle under a node whose matrix flattens it on z.
 * Real vizReps author flattened primitives exactly this way — the "Sphere" node of
 * the Petri-net "Place" model carries a `matrix` with 0.1 in the z-scale slot.
 */
function makeFlattenedGltf(): string {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bytes = new Uint8Array(positions.buffer);
  const uri = "data:application/octet-stream;base64," + btoa(String.fromCharCode(...bytes));

  return JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    // column-major; the 0.1 in slot 10 is the z scale
    nodes: [{ name: "Sphere", mesh: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bytes.byteLength, target: 34962 }],
    buffers: [{ byteLength: bytes.byteLength, uri }],
  });
}

describe("graphic_gltf", () => {
  it("keeps the scale a glTF node bakes into its own matrix", async () => {
    const [mesh] = await graphicContext.graphic_gltf(makeFlattenedGltf());

    // Regression: the flattened spheres of Place / Variable / Start Event rendered as
    // full spheres because an unconditional scale.set() overwrote the node's own scale.
    expect(mesh.scale.z).toBeCloseTo(0.1);
    expect(mesh.scale.x).toBeCloseTo(1);
  });

  it("multiplies an explicit scale onto the node's own scale", async () => {
    const [mesh] = await graphicContext.graphic_gltf(makeFlattenedGltf(), 0, 0, 0, [2, 2, 2]);

    expect(mesh.scale.toArray().map((v) => Number(v.toFixed(3)))).toEqual([2, 2, 0.2]);
  });
});

// ---------------------------------------------------------------------------------------
// Relations, labels, buttons, scale, merging and glTF placement. Each of these was a bug
// that a headless WebGL check showed on screen; the comments say what it looked like.
// ---------------------------------------------------------------------------------------

function expectPosition(object: THREE.Object3D, expected: [number, number, number]) {
  object.position.toArray().forEach((value, axis) => expect(value).toBeCloseTo(expected[axis]));
}

/** A relation vizRep: a line, a small from-end and a 0.3 to-end, plus `extra` statements. */
function relationVizRep(extra = "", colour = "black", toSize = 0.3): string {
  return `async function vizRep(gc) {
    await gc.rel_graphic_line('${colour}', 0.003, false, 0, 0, 0);
    await gc.rel_from_object(await gc.graphic_cube(0.1, 0.1, 0.1, 'white'));
    await gc.rel_to_object(await gc.graphic_cube(${toSize}, ${toSize}, ${toSize}, 'black'));
    ${extra}
  }`;
}

/** Draw a relation the way the scene loader does; its uuid is CURRENT_UUID. */
async function drawRelation(code: string): Promise<Line2> {
  await graphicContext.runVizRepFunction(code);
  return graphicContext.drawVizRep_rel();
}

async function redrawRelation(code: string) {
  await graphicContext.runVizRepFunction(code);
  await graphicContext.updateVizRepRelClass({ uuid: CURRENT_UUID } as RelationclassInstance);
}

describe("drawing and redrawing relations", () => {
  // The redraw handed the drawn line the re-run's one-point geometry, which the animator
  // kept because nothing had moved: the line vanished after e.g. an Arc's Weight edit.
  it("keeps the drawn line's route on a redraw and takes the new style", async () => {
    const line = await drawRelation(relationVizRep());
    const routed = new LineGeometry();
    routed.setPositions([0, 0, 0, 5, 0, 0]); // what the animator does when it routes the line
    line.geometry = routed;

    await redrawRelation(relationVizRep("", "red"));

    expect(line.geometry).toBe(routed);
    expect((line.material as LineMaterial).color.getHexString()).toBe("ff0000");
  });

  // Every redraw left one more line in the scene and in the animator's update list.
  it("leaves no second line behind after a redraw", async () => {
    const line = await drawRelation(relationVizRep());
    await redrawRelation(relationVizRep());
    await redrawRelation(relationVizRep());

    expect(fakeGlobal.globalObject.scene.children.filter((c) => (c as Line2).isLine2)).toEqual([line]);
    expect(fakeGlobal.globalObject.updateLinesArray).toEqual([line]);
  });

  // The animator positions children[0] and children[1] every frame and threw every frame
  // when a vizRep drew only the line.
  it("gives a relation drawn without end markers two empty ends", async () => {
    const line = await drawRelation(`async function vizRep(gc) { await gc.rel_graphic_line('black', 0.003, false, 0, 0, 0); }`);

    expect(line.children).toHaveLength(2);
    for (const end of line.children) expect(end.userData.boxParameter.toArray()).toEqual([0, 0, 0]);
  });

  it("updates an end's size on a redraw, which the animator steps the end back by", async () => {
    const line = await drawRelation(relationVizRep());
    expect(line.children[1].userData.boxParameter.x).toBeCloseTo(0.3);

    await redrawRelation(relationVizRep("", "black", 0.8));

    expect(line.children[1].userData.boxParameter.x).toBeCloseTo(0.8);
  });

  it("does nothing for a relation that is no longer drawn", async () => {
    await expect(redrawRelation(relationVizRep())).resolves.toBeUndefined();
    expect(fakeGlobal.globalObject.scene.children).toHaveLength(0);
  });

  // With two middle labels the first stayed at the world origin, and a label's own
  // offset from the middle was dropped.
  it("moves every middle label to the line's middle, each with its own offset", async () => {
    const line = await drawRelation(
      relationVizRep(`
        await gc.rel_graphic_text_middle(await gc.graphic_text(0, 0.3, 0, 0.1, 'black', 'A'));
        await gc.rel_graphic_text_middle(await gc.graphic_text(0, -0.3, 0, 0.1, 'black', 'B'));`),
    );

    line.userData.midPoint = new THREE.Vector3(4, 2, 0); // what the animator does
    const [a, b] = line.userData.Label as THREE.Object3D[];

    expectPosition(a, [4, 2.3, 0]);
    expectPosition(b, [4, 1.7, 0]);
  });

  it("puts a redraw's middle labels at the middle the line already has", async () => {
    const withLabel = relationVizRep(`await gc.rel_graphic_text_middle(await gc.graphic_text(0, 0.3, 0, 0.1, 'black', 'A'));`);
    const line = await drawRelation(withLabel);
    line.userData.midPoint = new THREE.Vector3(4, 2, 0);

    await redrawRelation(withLabel);

    expect(line.userData.Label).toHaveLength(1);
    expectPosition(line.userData.Label[0], [4, 2.3, 0]);
  });

  // Buttons in a relation vizRep were silently dropped.
  it("draws a relation's buttons at the line's middle, clickable and replaced on a redraw", async () => {
    const withButton = relationVizRep(`await gc.graphic_button(await gc.graphic_cube(0.2, 0.2, 0.1, 'red', undefined, 0, 0.5, 0), 'code');`);
    const line = await drawRelation(withButton);
    const button = line.children.find((c) => c.userData.isButton)!;

    expect(fakeGlobal.globalObject.buttonObjects).toEqual([button]);
    line.userData.midPoint = new THREE.Vector3(3, 1, 0);
    expectPosition(button, [3, 1.5, 0]);

    await redrawRelation(withButton);

    expect(line.children.filter((c) => c.userData.isButton)).toHaveLength(1);
    expect(fakeGlobal.globalObject.buttonObjects).toHaveLength(1);
  });
});

describe("labels, buttons and scale", () => {
  // The label variables were found by guessing — the first key with "rel" and "y" was y —
  // so `type_x_rel` (t-y-pe) set the y of a "type" label.
  it("positions a label by the variables graphic_text names", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_cube(3, 3, 0.1, 'grey');
      await gc.setVariable('type_x_rel', 1, true); await gc.setVariable('type_y_rel', -1.2, true); await gc.setVariable('type_z_rel', 0.1, true);
      await gc.graphic_text(1, -1.2, 0.1, 0.3, 'black', 'TYPE', 'type_x_rel', 'type_y_rel', 'type_z_rel');
    }`);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(), classInstance);

    expectPosition(object.userData.Label[0], [1, -1.2, 0.1]);
  });

  // The redraw scaled a mesh that is not on the canvas, so the new labels of an object
  // scaled 2x came back twice their size.
  it("keeps the labels of a scaled object at their own size after a redraw", async () => {
    const classInstance = makeClassInstance();
    (classInstance.custom_variables as Record<string, unknown>).scale = { x: 2, y: 2, z: 2 };
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    const object = await graphicContext.drawVizRep(new THREE.Vector3(), classInstance);

    await graphicContext.runVizRepFunction(CUBE_WITH_LABEL_VIZREP);
    await graphicContext.updateVizRepClass(classInstance);

    expect((object.userData.Label[0] as THREE.Object3D).scale.x).toBeCloseTo(0.5);
  });

  it("leaves attached ports, and the port's own labels, to the port's scale", async () => {
    const classInstance = makeClassInstance();
    (classInstance.custom_variables as Record<string, unknown>).scale = { x: 2, y: 2, z: 2 };
    classInstance.port_instance = [{ uuid: "port-1" } as PortInstance];
    const object = new THREE.Mesh();
    const port = new THREE.Mesh();
    port.uuid = "port-1";
    port.scale.set(4, 4, 4); // as its own setScale left it
    const portLabel = new THREE.Object3D();
    portLabel.scale.set(0.25, 0.25, 0.25);
    port.add(portLabel);
    const label = new THREE.Object3D();
    object.add(port, label);

    await graphicContext.setScale(object, classInstance);

    expect(label.scale.x).toBeCloseTo(0.5);
    expect(port.scale.x).toBe(4);
    expect(portLabel.scale.x).toBe(0.25);
  });

  // A port's buttons were silently dropped.
  it("draws a port's buttons", async () => {
    const portInstance = { uuid: "port-1", rotation: { x: 0, y: 0, z: 0, w: 1 }, custom_variables: {} } as unknown as PortInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_cube(0.3, 0.3, 0.1, 'blue');
      await gc.graphic_button(await gc.graphic_cube(0.1, 0.1, 0.1, 'red'), 'code');
    }`);

    const object = await graphicContext.drawVizRepPort(new THREE.Vector3(), portInstance);

    expect(object.children.filter((c) => c.userData.isButton)).toHaveLength(1);
    expect(fakeGlobal.globalObject.buttonObjects).toHaveLength(1);
  });

  // Iterating the live children array skipped the button after every one removed.
  it("removes every button of an object", async () => {
    const object = new THREE.Mesh();
    for (let i = 0; i < 3; i++) {
      const button = new THREE.Mesh();
      button.userData.isButton = true;
      object.add(button);
    }

    await graphicContext.removeButtons(object);

    expect(object.children).toHaveLength(0);
  });

  // Same in deleteObject: every second label of a deleted object stayed pickable.
  it("deletes every child of a deleted object", async () => {
    const object = new THREE.Mesh();
    const children = [0, 1, 2, 3].map(() => new THREE.Mesh());
    object.add(...children);
    fakeGlobal.globalObject.scene.add(object);
    fakeGlobal.globalObject.dragObjects.push(object, ...children);

    await graphicContext.deleteObject(object);

    expect(object.children).toHaveLength(0);
    expect(fakeGlobal.globalObject.dragObjects).toHaveLength(0);
  });

  // It threw, which ended the vizRep run and left the instance undrawn.
  it("answers undefined for a variable the vizRep never set", async () => {
    await expect(graphicContext.getVariableValue("never-set")).resolves.toBeUndefined();
  });

  it("builds a cube of 12 triangles", async () => {
    const cube = await graphicContext.graphic_cube(1, 1, 1, "red");

    expect(cube.geometry.index!.count / 3).toBe(12);
  });
});

const STL_TRIANGLE = "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n";

describe("mergeOjects", () => {
  // An indexed cube and a non-indexed STL mesh merged into a null geometry, which broke
  // every frame of the canvas.
  it("merges an indexed and a non-indexed geometry", async () => {
    await graphicContext.graphic_cube(1, 1, 1, "blue");
    await graphicContext.graphic_stl(new TextEncoder().encode(STL_TRIANGLE).buffer as ArrayBuffer);

    const merged = await graphicContext.getMergedObjects();

    expect(merged.geometry.getAttribute("position").count).toBe(36 + 3);
    expect(merged.geometry.groups).toHaveLength(2);
  });

  // An attribute one object lacked was borrowed from another with a different vertex
  // count, which shifted the colours of everything after it.
  it("keeps each geometry's own vertex colours, and gives the others white", async () => {
    const triangle = new THREE.BufferGeometry();
    triangle.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    triangle.setAttribute("color", new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));
    const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    const coloured = new THREE.Mesh(triangle.toNonIndexed(), new THREE.MeshBasicMaterial({ vertexColors: true }));

    const merged = await graphicContext.mergeOjects([cube, coloured]);
    const colour = merged.geometry.getAttribute("color");

    expect(colour.count).toBe(merged.geometry.getAttribute("position").count);
    expect(Array.from(colour.array.slice(-9))).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(Array.from(colour.array.slice(0, 3))).toEqual([1, 1, 1]);
  });

  it("leaves the vizRep's own objects as they were", async () => {
    const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    cube.position.set(5, 0, 0);
    const before = Array.from(cube.geometry.getAttribute("position").array);

    await graphicContext.mergeOjects([cube]);

    expect(Array.from(cube.geometry.getAttribute("position").array)).toEqual(before);
  });
});

/** A glTF of one triangle mesh under a parent node moved by `parentTranslation`. */
function makeNestedGltf(parentTranslation: [number, number, number], unlit = false): string {
  const positions = new Float32Array([0, 0, 0, 0.2, 0, 0, 0, 0.2, 0]);
  const bytes = new Uint8Array(positions.buffer);
  const uri = "data:application/octet-stream;base64," + btoa(String.fromCharCode(...bytes));
  return JSON.stringify({
    asset: { version: "2.0" },
    ...(unlit ? { extensionsUsed: ["KHR_materials_unlit"] } : {}),
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "parent", translation: parentTranslation, children: [1] },
      { name: "child", mesh: 0, translation: [0, 0.8, 0] },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 0, 1] }, ...(unlit ? { extensions: { KHR_materials_unlit: {} } } : {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [0.2, 0.2, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bytes.byteLength, target: 34962 }],
    buffers: [{ byteLength: bytes.byteLength, uri }],
  });
}

describe("graphic_gltf placement and materials", () => {
  // A moved parent node was ignored: only a mesh's own transform was used.
  it("applies the transforms of a mesh's parent nodes", async () => {
    const [mesh] = await graphicContext.graphic_gltf(makeNestedGltf([1.5, 0, 0]));

    expectPosition(mesh, [1.5, 0.8, 0]);
  });

  // An explicit scale grew each part in place instead of scaling the model.
  it("scales the whole model about its origin, offsets included", async () => {
    const [mesh] = await graphicContext.graphic_gltf(makeNestedGltf([1.5, 0, 0]), 1, 0, 0, [2, 2, 2]);

    expectPosition(mesh, [4, 1.6, 0]);
    expect(mesh.scale.x).toBeCloseTo(2);
  });

  // Every material became Phong, which shaded the unlit BPMN gateways dark.
  it("keeps a material exported unlit unlit, and makes a lit one Phong", async () => {
    const [unlit] = await graphicContext.graphic_gltf(makeNestedGltf([0, 0, 0], true));
    const [lit] = await graphicContext.graphic_gltf(makeNestedGltf([0, 0, 0]));

    expect((unlit.material as THREE.Material).type).toBe("MeshBasicMaterial");
    expect((lit.material as THREE.Material).type).toBe("MeshPhongMaterial");
  });
});

describe("gc.THREE and graphic_mesh", () => {
  it("hands vizReps the three.js library the app draws with", () => {
    expect(graphicContext.THREE).toBe(THREE);
  });

  it("draws geometries a vizRep builds with gc.THREE, merged into the instance", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_mesh(new gc.THREE.RingGeometry(0.4, 0.45, 32), { color: '#00ff00' });
      await gc.graphic_mesh(new gc.THREE.CircleGeometry(0.4, 32), { color: 'red' }, 0, 0, -0.01);
    }`);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(), classInstance);

    const expected = new THREE.RingGeometry(0.4, 0.45, 32).getAttribute("position").count + new THREE.CircleGeometry(0.4, 32).getAttribute("position").count;
    expect(object.geometry.getAttribute("position").count).toBe(expected);
    const [ring, circle] = object.material as THREE.MeshBasicMaterial[];
    expect(ring.type).toBe("MeshBasicMaterial");
    expect(ring.color.getHexString()).toBe("00ff00");
    expect(circle.color.getHexString()).toBe("ff0000");
    expect(ring.side).toBe(THREE.DoubleSide);
  });

  it("places the shape at its offset and returns it", async () => {
    const mesh = await graphicContext.graphic_mesh(new THREE.ConeGeometry(0.1, 0.3, 8), {}, 1, 2, 3);

    expect(mesh.position.toArray()).toEqual([1, 2, 3]);
    expect(Object.values(graphicContext.object3D)).toContain(mesh);
  });

  it("makes it lit, see-through or one-sided on request", async () => {
    const mesh = await graphicContext.graphic_mesh(new THREE.BoxGeometry(1, 1, 1), { color: "blue", lit: true, opacity: 0.5, doubleSided: false });
    const material = mesh.material as THREE.MeshPhongMaterial;

    expect(material.type).toBe("MeshPhongMaterial");
    expect(material.transparent).toBe(true);
    expect(material.opacity).toBe(0.5);
    expect(material.side).toBe(THREE.FrontSide);
  });

  it("keeps the material of a complete mesh and adds the offset to its position", async () => {
    const own = new THREE.MeshStandardMaterial();
    const given = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), own);
    given.position.set(1, 0, 0);

    const mesh = await graphicContext.graphic_mesh(given, { color: "red" }, 0.5);

    expect(mesh).toBe(given);
    expect(mesh.material).toBe(own);
    expect(mesh.position.x).toBeCloseTo(1.5);
  });

  it("works as a relation end and as a button", async () => {
    await drawRelation(`async function vizRep(gc) {
      await gc.rel_graphic_line('black', 0.003, false, 0, 0, 0);
      await gc.rel_to_object(await gc.graphic_mesh(new gc.THREE.ConeGeometry(0.1, 0.3, 16), { color: 'black' }));
      await gc.graphic_button(await gc.graphic_mesh(new gc.THREE.CircleGeometry(0.1, 16), { color: 'red' }, 0, 0.3, 0), 'code');
    }`);
    const line = fakeGlobal.globalObject.updateLinesArray[0] as Line2;

    expect(line.children[1].userData.boxParameter.y).toBeCloseTo(0.3);
    expect(fakeGlobal.globalObject.buttonObjects).toHaveLength(1);
  });

  it("logs and draws nothing for something that is neither a geometry nor a mesh", async () => {
    const mesh = await graphicContext.graphic_mesh({} as never);

    expect(mesh).toBeInstanceOf(THREE.Mesh);
    expect(Object.values(graphicContext.object3D)).toHaveLength(0);
  });
});

describe("ready-made shapes", () => {
  const drawn = () => Object.values(graphicContext.object3D) as THREE.Mesh[];
  const size = (mesh: THREE.Mesh) => {
    mesh.geometry.computeBoundingBox();
    return mesh.geometry.boundingBox!.getSize(new THREE.Vector3());
  };

  it("draws a circle in a colour, at its offset", async () => {
    const circle = await graphicContext.graphic_circle(0.5, "red", 1, 2, 0);

    expect(circle.geometry.type).toBe("CircleGeometry");
    expect(size(circle).x).toBeCloseTo(1);
    expect((circle.material as THREE.MeshBasicMaterial).color.getHexString()).toBe("ff0000");
    expect(circle.position.toArray()).toEqual([1, 2, 0]);
    expect(drawn()).toEqual([circle]);
  });

  it("outlines a circle: black and 0.03 wide by default, just in front of it", async () => {
    const circle = await graphicContext.graphic_circle(0.5, { color: "yellow", outline: {} }, 1, 0, 0);
    const outline = drawn().find((mesh) => mesh !== circle)!;

    expect(outline.geometry.type).toBe("RingGeometry");
    expect(size(outline).x).toBeCloseTo(1.03);
    expect((outline.material as THREE.MeshBasicMaterial).color.getHexString()).toBe("000000");
    expect(outline.position.x).toBe(1);
    expect(outline.position.z).toBeCloseTo(0.001);
  });

  it("takes an outline given as just a colour", async () => {
    await graphicContext.graphic_circle(0.5, { outline: "blue" });

    const [, outline] = drawn();
    expect((outline.material as THREE.MeshBasicMaterial).color.getHexString()).toBe("0000ff");
  });

  it("draws a ring, and nothing for an inner radius that is not inside the outer one", async () => {
    const ring = await graphicContext.graphic_ring(0.4, 0.5, "green");
    expect(ring.geometry.type).toBe("RingGeometry");

    await graphicContext.graphic_ring(0.5, 0.4, "green");
    expect(drawn()).toEqual([ring]);
  });

  it("draws a cone that points at the target as a relation's to-end", async () => {
    await drawRelation(`async function vizRep(gc) {
      await gc.rel_graphic_line('black', 0.003, false, 0, 0, 0);
      await gc.rel_to_object(await gc.graphic_cone(0.12, 0.35, 'black'));
    }`);
    const line = fakeGlobal.globalObject.updateLinesArray[0] as Line2;

    expect(line.children[1].userData.boxParameter.y).toBeCloseTo(0.35);
  });

  it("draws a rounded rectangle of the given size, a texture spanning it once, and its outline", async () => {
    const rect = await graphicContext.graphic_rounded_rect(2.4, 1.4, 0.25, { color: "#fff3c4", outline: { width: 0.06 } });
    const uv = rect.geometry.getAttribute("uv");

    expect(size(rect).x).toBeCloseTo(2.4);
    expect(size(rect).y).toBeCloseTo(1.4);
    expect(Math.min(...Array.from(uv.array))).toBeCloseTo(0);
    expect(Math.max(...Array.from(uv.array))).toBeCloseTo(1);
    const outline = drawn().find((mesh) => mesh !== rect)!;
    expect(size(outline).x).toBeCloseTo(2.46);
  });

  it("clamps a corner radius larger than half the shorter side", async () => {
    const pill = await graphicContext.graphic_rounded_rect(2, 1, 5, "grey");

    expect(size(pill).y).toBeCloseTo(1);
  });

  it("draws a shape through its points, outlined, and nothing for fewer than three points", async () => {
    const diamond = await graphicContext.graphic_shape(
      [
        [0, 1],
        [1, 0],
        [0, -1],
        [-1, 0],
      ],
      { color: "#f6c945", outline: "black" },
    );

    expect(size(diamond).toArray()).toEqual([2, 2, 0]);
    expect(drawn()).toHaveLength(2);

    await graphicContext.graphic_shape([[0, 0], [1, 1]], "red");
    expect(drawn()).toHaveLength(2);
  });

  it("draws a polyline as a band of the given width", async () => {
    const line = await graphicContext.graphic_polyline([[0, 0], [2, 0]], 0.1, "black");

    expect(size(line).x).toBeCloseTo(2);
    expect(size(line).y).toBeCloseTo(0.1);
  });

  it("closes a polyline whose last point repeats its first, rounding every corner", async () => {
    const square = await graphicContext.graphic_polyline([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]], 0.1, "black");

    // The corner discs reach half the width beyond every side.
    expect(size(square).x).toBeCloseTo(1.1);
    expect(size(square).y).toBeCloseTo(1.1);
  });

  it("logs and draws nothing for sizes that are not positive", async () => {
    await graphicContext.graphic_circle(0, "red");
    await graphicContext.graphic_cone(0.1, -1, "red");
    await graphicContext.graphic_rounded_rect(Number.NaN, 1, 0, "red");
    await graphicContext.graphic_polyline([[0, 0], [1, 0]], 0, "red");

    expect(drawn()).toHaveLength(0);
  });

  it("merges every ready-made shape of a vizRep into the instance", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_rounded_rect(2.4, 1.4, 0.25, { color: '#fff3c4', outline: {} });
      await gc.graphic_circle(0.2, 'red', -0.8, 0.3, 0.01);
      await gc.graphic_ring(0.1, 0.15, 'black', 0.8, 0.3, 0.01);
      await gc.graphic_shape([[0, 0.2], [0.2, 0], [0, -0.2], [-0.2, 0]], 'blue', 0, -0.3, 0.01);
      await gc.graphic_polyline([[-1.2, 0], [1.2, 0]], 0.02, 'black', 0, 0, 0.01);
      await gc.graphic_cone(0.1, 0.3, 'green', 0, 0.4, 0.01);
    }`);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(), classInstance);

    expect(object.geometry.groups).toHaveLength(7); // the rounded rectangle has an outline
    expect((object.material as THREE.Material[]).length).toBe(7);
  });
});

describe("dashes, depth and torus", () => {
  const drawn = () => Object.values(graphicContext.object3D) as THREE.Mesh[];
  const size = (mesh: THREE.Mesh) => {
    mesh.geometry.computeBoundingBox();
    return mesh.geometry.boundingBox!.getSize(new THREE.Vector3());
  };
  const vertices = (mesh: THREE.Mesh) => {
    const position = mesh.geometry.getAttribute("position");
    return Array.from({ length: position.count }, (_, i) => [position.getX(i), position.getY(i)]);
  };

  it("cuts a dashed polyline into dashes of the given length", async () => {
    const line = await graphicContext.graphic_polyline([[0, 0], [2, 0]], 0.1, { color: "black", dash: [0.2, 0.2] });

    // Dashes at 0-0.2, 0.4-0.6, ... 1.6-1.8: five, each two triangles.
    expect(line.geometry.getAttribute("position").count).toBe(5 * 6);
    expect(size(line).x).toBeCloseTo(1.8);
  });

  it("runs the dash pattern on around a corner", async () => {
    // 0.6 drawn, 0.2 gap: dashes 0-0.6, 0.8-1.4 (around the corner at 1.0), 1.6-2.0.
    const line = await graphicContext.graphic_polyline([[0, 0], [1, 0], [1, 1]], 0.1, { dash: [0.6, 0.2] });
    const points = vertices(line);

    const inFirstGap = points.some(([x, y]) => x > 0.61 && x < 0.79 && Math.abs(y) < 0.06);
    const inSecondGap = points.some(([x, y]) => y > 0.41 && y < 0.59 && Math.abs(x - 1) < 0.06);
    expect(inFirstGap || inSecondGap).toBe(false);
    expect(points.some(([x, y]) => Math.abs(x - 1) < 0.06 && Math.abs(y - 0.4) < 1e-6)).toBe(true);
  });

  it("dashes the outline of a circle", async () => {
    await graphicContext.graphic_circle(0.5, { color: "white", outline: { dash: [0.2, 0.1] } });

    const [, outline] = drawn();
    expect(outline.geometry.type).toBe("BufferGeometry"); // a dashed band, not the solid ring
    expect(size(outline).x).toBeCloseTo(1.03, 1);
  });

  it("draws a solid line for a dash that is not two positive lengths", async () => {
    await graphicContext.graphic_circle(0.5, { outline: { dash: [0.2] } });

    const [, outline] = drawn();
    expect(outline.geometry.type).toBe("RingGeometry");
  });

  it("gives a flat shape depth: a slab whose front stays at z = 0", async () => {
    const rect = await graphicContext.graphic_rounded_rect(2, 1, 0.2, { color: "#90caf9", depth: 0.3 });
    rect.geometry.computeBoundingBox();

    expect(rect.geometry.type).toBe("ExtrudeGeometry");
    expect(rect.geometry.boundingBox!.max.z).toBeCloseTo(0);
    expect(rect.geometry.boundingBox!.min.z).toBeCloseTo(-0.3);
    expect(size(rect).x).toBeCloseTo(2);
  });

  it("gives a circle and a shape depth too, and keeps a shape flat for a bad depth", async () => {
    const coin = await graphicContext.graphic_circle(0.5, { depth: 0.1 });
    const diamond = await graphicContext.graphic_shape([[0, 1], [1, 0], [0, -1], [-1, 0]], { depth: 0.2 });
    const flat = await graphicContext.graphic_circle(0.5, { depth: -1 });

    expect(coin.geometry.type).toBe("ExtrudeGeometry");
    expect(size(coin).x).toBeCloseTo(1, 2);
    expect(size(coin).z).toBeCloseTo(0.1);
    expect(size(diamond).z).toBeCloseTo(0.2);
    expect(flat.geometry.type).toBe("CircleGeometry");
  });

  it("draws a torus lying in the xy plane, and nothing for a bad size", async () => {
    const torus = await graphicContext.graphic_torus(0.45, 0.04, { color: "#2e7d32", lit: true });
    await graphicContext.graphic_torus(0.45, 0);

    expect(torus.geometry.type).toBe("TorusGeometry");
    expect(size(torus).x).toBeCloseTo(0.98);
    expect(size(torus).z).toBeCloseTo(0.08);
    expect((torus.material as THREE.Material).type).toBe("MeshPhongMaterial");
    expect(drawn()).toEqual([torus]);
  });

  it("merges dashed, extruded and torus shapes into the instance", async () => {
    const classInstance = makeClassInstance();
    fakeGlobal.globalObject.current_class_instance = classInstance;
    await graphicContext.runVizRepFunction(`async function vizRep(gc) {
      await gc.graphic_rounded_rect(3, 2, 0.2, { color: '#e3f2fd', depth: 0.2, outline: { dash: [0.15, 0.1] } });
      await gc.graphic_polyline([[-1.5, 0], [1.5, 0]], 0.03, { color: 'black', dash: [0.1, 0.05] }, 0, 0, 0.01);
      await gc.graphic_torus(0.3, 0.04, 'green', 0, 0, 0.05);
    }`);

    const object = await graphicContext.drawVizRep(new THREE.Vector3(), classInstance);

    expect(object.geometry.groups).toHaveLength(4); // slab, its dashed outline, the line, the torus
  });
});

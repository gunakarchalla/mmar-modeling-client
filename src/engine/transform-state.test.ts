import { describe, it, expect, beforeEach, vi } from "vitest";
import * as THREE from "three";

/**
 * transform-state: who is moving, turning or resizing what. The local half is read
 * live from the gizmo and the XR hands; collaborators' come from their awareness state.
 *
 * global-definition is faked (importing it for real builds a WebGLRenderer at module
 * scope); THREE is real, and so is the awareness shape the module reads.
 */

const fake = vi.hoisted(() => ({
  globalObject: {
    transformControls: undefined as unknown,
    camera: undefined as unknown,
    ARCamera: undefined as unknown,
    scene: undefined as unknown as THREE.Scene,
    sharedDocServiceRef: null as unknown,
    selectedTab: 0,
  },
}));
vi.mock("@/engine/global-definition", () => fake);

const { localTransforms, peerTransforms, getTransformState, announceLocalTransforms, TRANSFORMS_FIELD } = await import("@/engine/transform-state");
const g = fake.globalObject;

const IDLE = { moving: false, rotating: false, scaling: false };

/** A stand-in for a shared session: just the awareness calls transform-state makes. */
function fakeSession(clientID: number, states: Array<[number, unknown]>) {
  return {
    awareness: {
      clientID,
      getStates: () => new Map(states),
      setLocalStateField: vi.fn(),
    },
  };
}

/** Make `sessions[tab]` the session of each tab. */
function shareTabs(...sessions: unknown[]) {
  g.sharedDocServiceRef = { forTab: (tab: number) => sessions[tab] ?? null };
}

beforeEach(() => {
  g.transformControls = undefined;
  g.camera = new THREE.PerspectiveCamera();
  g.ARCamera = new THREE.PerspectiveCamera();
  g.scene = new THREE.Scene();
  g.sharedDocServiceRef = null;
  g.selectedTab = 0;
});

describe("the local user's transforms", () => {
  it("reports the object on the gizmo while a drag is in progress, in the gizmo's mode", () => {
    const object = new THREE.Object3D();
    g.transformControls = { dragging: true, object, mode: "rotate" };

    expect(localTransforms()).toEqual([{ uuid: object.uuid, moving: false, rotating: true, scaling: false }]);
    expect(getTransformState(object.uuid)).toEqual({ moving: false, rotating: true, scaling: false });
  });

  it("reports nothing for an object merely attached to the gizmo", () => {
    const object = new THREE.Object3D();
    g.transformControls = { dragging: false, object, mode: "translate" };

    expect(localTransforms()).toEqual([]);
    expect(getTransformState(object.uuid)).toEqual(IDLE);
  });

  it("reports an object held in an XR hand as moving and turning", () => {
    const controller = new THREE.Group();
    const held = new THREE.Object3D();
    controller.attach(held);
    controller.userData.selected = held;
    g.scene.add(controller);
    g.camera = g.ARCamera;

    expect(getTransformState(held.uuid)).toEqual({ moving: true, rotating: true, scaling: false });
  });

  it("does not look for XR hands outside an XR session", () => {
    const controller = new THREE.Group();
    const held = new THREE.Object3D();
    controller.add(held);
    controller.userData.selected = held;
    g.scene.add(controller);

    expect(getTransformState(held.uuid)).toEqual(IDLE);
  });
});

describe("collaborators' transforms", () => {
  it("reads what peers announce, skipping our own announcement and anything malformed", () => {
    shareTabs(
      fakeSession(1, [
        [1, { [TRANSFORMS_FIELD]: [{ uuid: "A", moving: true }] }],
        [2, { [TRANSFORMS_FIELD]: [{ uuid: "A", scaling: true }, { uuid: 7 }, null] }],
        [3, { [TRANSFORMS_FIELD]: "not a list" }],
        [4, { user: {} }],
      ]),
    );

    expect(peerTransforms()).toEqual([{ uuid: "A", moving: false, rotating: false, scaling: true }]);
    expect(getTransformState("A")).toEqual({ moving: false, rotating: false, scaling: true });
  });

  it("only reads the active tab's session", () => {
    shareTabs(fakeSession(1, []), fakeSession(1, [[2, { [TRANSFORMS_FIELD]: [{ uuid: "A", moving: true }] }]]));

    expect(getTransformState("A")).toEqual(IDLE);
    g.selectedTab = 1;
    expect(getTransformState("A")).toEqual({ moving: true, rotating: false, scaling: false });
  });

  it("combines the local user and peers transforming the same object", () => {
    const object = new THREE.Object3D();
    g.transformControls = { dragging: true, object, mode: "translate" };
    shareTabs(fakeSession(1, [[2, { [TRANSFORMS_FIELD]: [{ uuid: object.uuid, rotating: true }] }]]));

    expect(getTransformState(object.uuid)).toEqual({ moving: true, rotating: true, scaling: false });
  });
});

describe("announceLocalTransforms", () => {
  it("announces the live list in the active tab's session, and clears it in the one it leaves", () => {
    const first = fakeSession(1, []);
    const second = fakeSession(1, []);
    shareTabs(first, second);
    const object = new THREE.Object3D();
    g.transformControls = { dragging: true, object, mode: "scale" };

    announceLocalTransforms();
    expect(first.awareness.setLocalStateField).toHaveBeenLastCalledWith(TRANSFORMS_FIELD, [
      { uuid: object.uuid, moving: false, rotating: false, scaling: true },
    ]);

    g.transformControls = { dragging: false, object, mode: "scale" };
    g.selectedTab = 1;
    announceLocalTransforms();
    expect(first.awareness.setLocalStateField).toHaveBeenLastCalledWith(TRANSFORMS_FIELD, []);
    expect(second.awareness.setLocalStateField).toHaveBeenLastCalledWith(TRANSFORMS_FIELD, []);
  });

  it("is a no-op outside a shared session", () => {
    g.sharedDocServiceRef = null;
    expect(() => announceLocalTransforms()).not.toThrow();
  });
});

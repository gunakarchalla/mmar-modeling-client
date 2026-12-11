import { globalObject } from "@/engine/global-definition";
import type { SharedSession } from "@/resources/collaboration/shared-doc-service";

/**
 * Who is moving, turning or resizing which object right now: the local user and the
 * collaborators in the active tab's shared session.
 *
 * The expression API exposes it as `getTransformState(uuid)`, so stored code — a
 * mechanism that snaps objects into place, say — can keep its hands off an object while
 * someone is transforming it. The setters there deliberately do not check it themselves:
 * when to move an object is the metamodel's decision, not the platform's.
 *
 * The local half is read live from the gizmo and the XR hands every time, never from a
 * flag of its own, so it cannot be left stale by a drag that ended oddly. Collaborators
 * cannot be read that way, so each client announces its own transforms in its awareness
 * state (`transforms`) whenever they can change, and reads its peers' from theirs.
 */

export type TransformState = { moving: boolean; rotating: boolean; scaling: boolean };

/** One object being transformed, as announced to collaborators. */
export type ObjectTransform = TransformState & { uuid: string };

/** The awareness field each client announces its transforms in. */
export const TRANSFORMS_FIELD = "transforms";

function fromGizmoMode(mode: string | undefined): TransformState {
  return { moving: mode === "translate", rotating: mode === "rotate", scaling: mode === "scale" };
}

/**
 * What the local user is transforming right now:
 * - the object attached to the gizmo, while a drag is in progress, in the gizmo's mode;
 * - in an XR session, every object held in a hand. ar-initiator re-parents a pinched
 *   object onto the hand's controller and records it as `controller.userData.selected`;
 *   a held object follows the hand, so it moves and turns.
 */
export function localTransforms(): ObjectTransform[] {
  const transforms: ObjectTransform[] = [];

  const controls = globalObject.transformControls;
  if (controls?.dragging && controls.object) {
    transforms.push({ uuid: controls.object.uuid, ...fromGizmoMode(controls.mode) });
  }

  if (globalObject.camera && globalObject.camera === globalObject.ARCamera) {
    globalObject.scene?.traverse((object) => {
      if (object.parent?.userData?.selected === object) {
        transforms.push({ uuid: object.uuid, moving: true, rotating: true, scaling: false });
      }
    });
  }

  return transforms;
}

function activeSession(): SharedSession | null {
  return globalObject.sharedDocServiceRef?.forTab(globalObject.selectedTab) ?? null;
}

/** One entry of a peer's announcement, or undefined if it is not one. Peers' state is input, so it is checked. */
function readObjectTransform(entry: unknown): ObjectTransform | undefined {
  const candidate = entry as Partial<ObjectTransform> | null | undefined;
  if (typeof candidate?.uuid !== "string") return undefined;
  return {
    uuid: candidate.uuid,
    moving: candidate.moving === true,
    rotating: candidate.rotating === true,
    scaling: candidate.scaling === true,
  };
}

/** What the collaborators in the active tab's shared session say they are transforming. */
export function peerTransforms(): ObjectTransform[] {
  const session = activeSession();
  if (!session) return [];

  const transforms: ObjectTransform[] = [];
  const ownId = session.awareness.clientID;
  session.awareness.getStates().forEach((state, clientId) => {
    if (clientId === ownId) return;
    const announced = (state as Record<string, unknown> | undefined)?.[TRANSFORMS_FIELD];
    if (!Array.isArray(announced)) return;
    for (const entry of announced) {
      const transform = readObjectTransform(entry);
      if (transform) transforms.push(transform);
    }
  });
  return transforms;
}

/**
 * Whether anyone, the local user or a collaborator, is moving, turning or resizing the
 * object with this uuid right now. Two people can transform one object at once, so
 * each kind is true if anyone is doing it.
 */
export function getTransformState(uuid: string): TransformState {
  const state: TransformState = { moving: false, rotating: false, scaling: false };
  for (const transform of [...localTransforms(), ...peerTransforms()]) {
    if (transform.uuid !== uuid) continue;
    state.moving ||= transform.moving;
    state.rotating ||= transform.rotating;
    state.scaling ||= transform.scaling;
  }
  return state;
}

/** The session the last announcement went to, so it can be cleared there when the active tab changes. */
let announcedTo: SharedSession | null = null;

/**
 * Tell collaborators what the local user is transforming now. Called wherever that can
 * change: a gizmo drag starting or ending, the gizmo being replaced, an XR hand grabbing
 * or letting go, the XR session ending.
 *
 * Each call announces the whole live list rather than a change to it, so one missed
 * call is put right by the next. A no-op outside a shared session.
 */
export function announceLocalTransforms(): void {
  const session = activeSession();
  // A destroyed session has no local state, which makes this a no-op there.
  if (announcedTo && announcedTo !== session) announcedTo.awareness.setLocalStateField(TRANSFORMS_FIELD, []);
  announcedTo = session;
  session?.awareness.setLocalStateField(TRANSFORMS_FIELD, localTransforms());
}

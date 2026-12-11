import type * as THREE from "three";

/** A scale as the engine stores it (`custom_variables.scale`) and three.js applies it. */
export type Scale = { x: number; y: number; z: number };

/**
 * The one rule for how an object's scale reaches what is attached to it.
 *
 * A child inherits its parent's scale, which is right for the shape but wrong for its
 * labels and buttons: they would grow and shrink with it. So each direct child is given
 * the inverse of the object's scale, which keeps its size on screen, unless it carries a
 * scale of its own (`userData.custom_variables.scale`), which it keeps.
 *
 * Attached ports are left alone: each is an instance with its own scale, set when it is
 * drawn. Only direct children are visited: anything nested inside a child is sized
 * relative to that child, so walking the whole tree gave a port's labels the inverse of
 * the CLASS's scale on top of the port's own.
 *
 * Drawing, the end of a resize with the gizmo, a collaborator's resize, undo/redo and
 * the expression API all scale objects; they all come through here so they cannot drift
 * apart again.
 *
 * Leaf module on purpose (three's types only): y-mapping imports it and must stay out of
 * the engine's runtime import graph.
 */
export function counterScaleChildren(object: THREE.Object3D, portUuids: Iterable<string> = []): void {
  const ports = new Set(portUuids);
  for (const child of object.children) {
    if (ports.has(child.uuid)) continue;
    const ownScale = child.userData?.custom_variables?.["scale"] as Scale | undefined;
    if (ownScale) child.scale.set(ownScale.x, ownScale.y, ownScale.z);
    else child.scale.set(1 / object.scale.x, 1 / object.scale.y, 1 / object.scale.z);
  }
}

/** Give `object` this scale, and keep its labels and buttons at their size (see above). */
export function applyScale(object: THREE.Object3D, scale: Scale, portUuids: Iterable<string> = []): void {
  object.scale.set(scale.x, scale.y, scale.z);
  counterScaleChildren(object, portUuids);
}

/** The uuids of the ports attached to an instance, for the two functions above. */
export function portUuidsOf(instance: unknown): string[] {
  const ports = (instance as { port_instance?: { uuid?: string }[] } | undefined)?.port_instance;
  return (ports ?? []).map((port) => port?.uuid).filter((uuid): uuid is string => typeof uuid === "string");
}

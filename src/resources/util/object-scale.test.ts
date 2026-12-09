import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { applyScale, counterScaleChildren, portUuidsOf } from "./object-scale";

/**
 * The one rule every scaling path shares: labels and buttons keep their size, a child
 * with a scale of its own keeps that, attached ports keep theirs, and nothing nested
 * deeper is touched.
 */
describe("object-scale", () => {
  function scaledObject() {
    const object = new THREE.Object3D();
    const label = new THREE.Object3D();
    const ownScaled = new THREE.Object3D();
    ownScaled.userData.custom_variables = { scale: { x: 0.7, y: 0.7, z: 0.7 } };
    const port = new THREE.Object3D();
    port.uuid = "port-1";
    port.scale.set(3, 3, 3);
    const portLabel = new THREE.Object3D();
    portLabel.scale.set(1 / 3, 1 / 3, 1 / 3);
    port.add(portLabel);
    object.add(label, ownScaled, port);
    return { object, label, ownScaled, port, portLabel };
  }

  it("applyScale scales the object and gives its labels the inverse", () => {
    const { object, label } = scaledObject();

    applyScale(object, { x: 2, y: 4, z: 1 });

    expect(object.scale.toArray()).toEqual([2, 4, 1]);
    expect(label.scale.toArray()).toEqual([0.5, 0.25, 1]);
  });

  it("keeps a child's own scale", () => {
    const { object, ownScaled } = scaledObject();

    applyScale(object, { x: 2, y: 2, z: 2 });

    expect(ownScaled.scale.toArray()).toEqual([0.7, 0.7, 0.7]);
  });

  // The gizmo and collaborator paths used to walk the whole tree, which gave a port's
  // labels the inverse of the CLASS's scale on top of the port's own.
  it("leaves attached ports, and what is inside them, to the port's own scale", () => {
    const { object, port, portLabel } = scaledObject();

    applyScale(object, { x: 2, y: 2, z: 2 }, ["port-1"]);

    expect(port.scale.toArray()).toEqual([3, 3, 3]);
    expect(portLabel.scale.x).toBeCloseTo(1 / 3);
  });

  it("counterScaleChildren corrects the children for the scale the object already has", () => {
    const { object, label } = scaledObject();
    object.scale.set(5, 5, 5);

    counterScaleChildren(object);

    expect(label.scale.x).toBeCloseTo(0.2);
  });

  it("portUuidsOf lists an instance's ports, and nothing for anything else", () => {
    expect(portUuidsOf({ port_instance: [{ uuid: "p1" }, { uuid: "p2" }, {}] })).toEqual(["p1", "p2"]);
    expect(portUuidsOf({})).toEqual([]);
    expect(portUuidsOf(undefined)).toEqual([]);
  });
});

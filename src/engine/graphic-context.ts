import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";

import { Text } from "troika-three-text";

import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { ObjectInstance, ClassInstance, PortInstance, UUID, RelationclassInstance } from "@gds";

import { globalObject } from "@/engine/global-definition";
import { metaUtility } from "@/resources/services/meta-utility";
import { instanceUtility } from "@/resources/services/instance-utility";
import { logger } from "@/resources/services/logger";
import { expressionUtility } from "@/resources/services/expression-utility";
import { vizRepReads } from "@/engine/vizrep-reads";

/**
 * The `gc` object every meta object's `vizRep(gc)` code string is evaluated against
 * (see `runVizRepFunction`).
 *
 * mmar-metamodeling-client/src/engine/graphic-context.ts is a copy of this file, and the
 * two are kept IDENTICAL apart from `runVizRepFunction` (the metamodeling client has no
 * read tracking): a fix here goes there too.
 *
 * The method surface is therefore an API: vizRep strings stored in the database call
 * these names with positional arguments, so methods must not be renamed, reordered or
 * have parameters inserted — including the ones this codebase never calls itself.
 *
 * Objects built by a vizRep run accumulate in the `object3D` / `labels` / `button3D` /
 * `rel_*` buckets keyed by three.js uuid; `drawVizRep*` then merges each bucket into
 * the mesh that goes into the scene, and `resetInstance()` empties them for the next
 * run.
 */

interface custom_object {
  [key: string]: any;
}

/** A coordinate a vizRep passed, or 0 when it passed none (or something that is not a number). */
function finiteOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * How graphic_mesh and the ready-made shapes are drawn: a colour, or these settings.
 * `outline` and `depth` apply to the flat ready-made shapes (circle, rounded rectangle,
 * shape), `dash` to graphic_polyline.
 */
type GraphicStyle =
  | string
  | {
      color?: string;
      map?: string;
      opacity?: number;
      lit?: boolean;
      doubleSided?: boolean;
      outline?: string | { color?: string; width?: number; dash?: number[] };
      depth?: number;
      dash?: number[];
    };

/** A point as vizReps write it: [x, y], [x, y, z] or { x, y, z }. */
type PointLike = number[] | { x: number; y: number; z?: number };

function toVector3(point: PointLike): THREE.Vector3 | undefined {
  const [x, y, z] = Array.isArray(point) ? point : [point?.x, point?.y, point?.z];
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return new THREE.Vector3(x, y, typeof z === "number" && Number.isFinite(z) ? z : 0);
}

/** The outline a style asks for, with its defaults (black, 0.03 wide), or undefined. */
function outlineOf(style: GraphicStyle | undefined): { color: string; width: number } | undefined {
  const outline = typeof style === "object" && style ? style.outline : undefined;
  if (!outline) return undefined;
  const { color, width } = typeof outline === "string" ? { color: outline, width: undefined } : outline;
  return { color: color ?? "black", width: typeof width === "number" && width > 0 ? width : 0.03 };
}

/**
 * A flat band `width` wide along `points`, in their plane (xy), as plain triangles — a
 * mesh, so unlike a three.js line it merges into an instance like every other part.
 * `closed` joins the last point back to the first. Where the band turns, a small disc
 * rounds the corner so it shows no notch. With `dash` ([dash length, gap length]) the
 * band is cut into dashes along its length, the pattern running on around corners.
 */
function ribbon(points: THREE.Vector3[], width: number, closed: boolean, dash?: [number, number]): THREE.BufferGeometry {
  const positions: number[] = [];
  if (dash) {
    for (const piece of dashes(points, closed, dash[0], dash[1])) appendRibbon(positions, piece, width, false);
  } else {
    appendRibbon(positions, points, width, closed);
  }
  const count = positions.length / 3;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(Array.from({ length: count }, () => [0, 0, 1]).flat(), 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2));
  return geometry;
}

/** The stretches of the path through `points` a dash pattern draws, each as its own points. */
function dashes(points: THREE.Vector3[], closed: boolean, dash: number, gap: number): THREE.Vector3[][] {
  const path = closed ? [...points, points[0]] : points;
  const pieces: THREE.Vector3[][] = [];
  let drawing = true;
  let left = dash; // what is left of the current dash, or gap
  let piece: THREE.Vector3[] = [path[0].clone()];
  for (let i = 0; i + 1 < path.length; i++) {
    let from = path[i].clone();
    const to = path[i + 1];
    let remaining = from.distanceTo(to);
    while (remaining > 1e-9) {
      const step = Math.min(left, remaining);
      const reached = from.clone().lerp(to, step / remaining);
      if (drawing) piece.push(reached);
      from = reached;
      remaining -= step;
      left -= step;
      if (left <= 1e-9) {
        if (drawing && piece.length > 1) pieces.push(piece);
        drawing = !drawing;
        left = drawing ? dash : gap;
        piece = drawing ? [from.clone()] : [];
      }
    }
  }
  if (drawing && piece.length > 1) pieces.push(piece);
  return pieces;
}

/** Add the triangles of one band (see `ribbon`) to `positions`. */
function appendRibbon(positions: number[], points: THREE.Vector3[], width: number, closed: boolean) {
  const half = Math.max(width, 0) / 2;
  const triangle = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  const direction = (a: THREE.Vector3, b: THREE.Vector3) => new THREE.Vector3(b.x - a.x, b.y - a.y, 0).normalize();

  const path = closed ? [...points, points[0]] : points;
  for (let i = 0; i + 1 < path.length; i++) {
    const [a, b] = [path[i], path[i + 1]];
    if (a.x === b.x && a.y === b.y) continue;
    const along = direction(a, b);
    const side = new THREE.Vector3(-along.y * half, along.x * half, 0);
    const [a1, a2, b1, b2] = [a.clone().add(side), a.clone().sub(side), b.clone().add(side), b.clone().sub(side)];
    triangle(a1, a2, b2);
    triangle(a1, b2, b1);
  }

  const JOIN_SEGMENTS = 12;
  for (let i = 0; i < points.length; i++) {
    if (!closed && (i === 0 || i === points.length - 1)) continue;
    const previous = points[(i - 1 + points.length) % points.length];
    const next = points[(i + 1) % points.length];
    const p = points[i];
    // A densely sampled curve barely turns at each point: no corner to round there.
    if (direction(previous, p).dot(direction(p, next)) > Math.cos(0.1)) continue;
    for (let s = 0; s < JOIN_SEGMENTS; s++) {
      const [from, to] = [(s / JOIN_SEGMENTS) * Math.PI * 2, ((s + 1) / JOIN_SEGMENTS) * Math.PI * 2];
      triangle(p, new THREE.Vector3(p.x + half * Math.cos(from), p.y + half * Math.sin(from), p.z), new THREE.Vector3(p.x + half * Math.cos(to), p.y + half * Math.sin(to), p.z));
    }
  }
}

/** `segments` points around a circle of `radius` about the origin, for a dashed circle outline. */
function circlePoints(radius: number, segments: number): THREE.Vector3[] {
  return Array.from({ length: segments }, (_, i) => {
    const angle = (i / segments) * Math.PI * 2;
    return new THREE.Vector3(radius * Math.cos(angle), radius * Math.sin(angle), 0);
  });
}

/**
 * A flat shape given `depth`: a solid slab whose front stays where the flat shape was
 * (z = 0, so labels in front of it stay in front) and whose thickness goes backwards.
 */
function extruded(shape: THREE.Shape, depth: number, curveSegments: number): THREE.BufferGeometry {
  return new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments }).translate(0, 0, -depth);
}

/** A rectangle centred on the origin with corners rounded by `radius` (at most half its shorter side). */
function roundedRectShape(width: number, height: number, radius: number): THREE.Shape {
  const [w, h] = [width / 2, height / 2];
  const r = Math.min(Math.max(radius, 0), w, h);
  const shape = new THREE.Shape();
  shape.moveTo(-w + r, -h);
  shape.lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r);
  shape.lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h);
  shape.lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r);
  shape.lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  return shape;
}

/** The corners of a shape's outline, its curves sampled; the closing point is not repeated. */
function outlinePoints(shape: THREE.Shape): THREE.Vector3[] {
  const points = shape.getPoints(12).map((point) => new THREE.Vector3(point.x, point.y, 0));
  if (points.length > 1 && points[0].equals(points[points.length - 1])) points.pop();
  return points;
}

/**
 * Texture coordinates spanning the geometry's bounds (0..1 across it), so a `map`
 * covers a shape once. three's ShapeGeometry uses the raw x / y as texture
 * coordinates, which repeats or stretches a texture on anything not 1 x 1.
 */
function fitUvsToBounds(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  const [width, height] = [max.x - min.x || 1, max.y - min.y || 1];
  const position = geometry.getAttribute("position");
  const uv = new Float32Array(position.count * 2);
  for (let i = 0; i < position.count; i++) {
    uv[2 * i] = (position.getX(i) - min.x) / width;
    uv[2 * i + 1] = (position.getY(i) - min.y) / height;
  }
  geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  return geometry;
}

/**
 * The attribute as a plain Float32 array of `itemSize` components per vertex: values
 * de-normalised, interleaving undone, missing trailing components set to `pad`.
 */
function plainFloat(attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, itemSize = attribute.itemSize, pad = 0): THREE.BufferAttribute {
  const array = new Float32Array(attribute.count * itemSize);
  for (let i = 0; i < attribute.count; i++) {
    for (let c = 0; c < itemSize; c++) array[i * itemSize + c] = c < attribute.itemSize ? attribute.getComponent(i, c) : pad;
  }
  return new THREE.BufferAttribute(array, itemSize);
}

/**
 * Make geometries mergeable by mergeGeometries, which wants all of them indexed or none,
 * the same attributes and morph targets on each, and each attribute with the same item
 * size, array type and normalisation everywhere. Changes the geometries it is given.
 *
 * - Interleaved attributes become plain ones.
 * - When some are indexed and some not, none is.
 * - An attribute some geometries lack is given to them with a neutral value at each of
 *   THEIR OWN vertices: normals computed, colours white (alpha 1), anything else 0.
 * - An attribute whose layout differs between geometries becomes plain floats with the
 *   largest item size everywhere.
 * - Morph targets are dropped unless every geometry has the same ones.
 */
/**
 * Give a drawn relation end the look of a re-run's end: geometry, material and the size
 * the animator steps the end back by (`boxParameter`), which used to stay the old one.
 */
function replaceRelationEnd(end: THREE.Mesh | undefined, replacement: THREE.Mesh | undefined) {
  if (!end || !replacement) return;
  const previousGeometry = end.geometry;
  const previousMaterials = ([] as THREE.Material[]).concat(end.material);
  end.geometry = replacement.geometry;
  end.material = replacement.material;
  end.userData.boxParameter = replacement.userData.boxParameter;
  previousGeometry?.dispose();
  for (const material of previousMaterials) material?.dispose();
}

function compatibleGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry[] {
  if (geometries.length < 2) return geometries;

  for (const geometry of geometries) {
    for (const [name, attribute] of Object.entries(geometry.attributes)) {
      if ((attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) geometry.setAttribute(name, plainFloat(attribute));
    }
  }

  const indexed = geometries.filter((geometry) => geometry.index !== null).length;
  let result = indexed > 0 && indexed < geometries.length ? geometries.map((geometry) => (geometry.index ? geometry.toNonIndexed() : geometry)) : geometries;

  const names = new Set(result.flatMap((geometry) => Object.keys(geometry.attributes)));
  for (const name of names) {
    const itemSize = Math.max(...result.map((geometry) => geometry.getAttribute(name)?.itemSize ?? 0));
    const fill = name === "color" ? 1 : 0;
    for (const geometry of result) {
      if (geometry.getAttribute(name)) continue;
      if (name === "normal") {
        geometry.computeVertexNormals();
      } else {
        const count = geometry.getAttribute("position").count;
        geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * itemSize).fill(fill), itemSize));
      }
    }
    const attributes = result.map((geometry) => geometry.getAttribute(name) as THREE.BufferAttribute);
    const first = attributes[0];
    const sameLayout = attributes.every(
      (attribute) => attribute.itemSize === first.itemSize && attribute.normalized === first.normalized && attribute.array.constructor === first.array.constructor,
    );
    if (!sameLayout) {
      result = result.map((geometry) => geometry.setAttribute(name, plainFloat(geometry.getAttribute(name), itemSize, fill)));
    }
  }

  const morphTargets = (geometry: THREE.BufferGeometry) => Object.keys(geometry.morphAttributes).sort().join();
  if (!result.every((geometry) => morphTargets(geometry) === morphTargets(result[0]))) {
    for (const geometry of result) {
      geometry.morphAttributes = {};
      geometry.morphTargetsRelative = false;
    }
  }
  return result;
}

export class GraphicContext {
  private globalObjectInstance = globalObject;
  private metaUtility = metaUtility;
  private instanceUtility = instanceUtility;
  private logger = logger;
  private expression = expressionUtility;

  //this are the objects where the object3ds are stored on call of a gc.function
  object3D: custom_object = {};
  button3D: custom_object = {};
  labels: custom_object = {};
  rel_from_objects: custom_object = {};
  rel_to_objects: custom_object = {};
  labels_rel_from_objects: custom_object = {};
  labels_rel_to_objects: custom_object = {};
  labels_rel_middle_objects: custom_object = {};
  attached_ports: custom_object = {};
  return_instances: ObjectInstance[];

  custom_variables: custom_object;
  //this is the current objectInstance, if available (for update)
  current_instance_object: ObjectInstance;

  /**
   * three.js itself, for vizReps: a vizRep is compiled from a string in global scope and
   * cannot import the library the app bundles. With it, a vizRep builds any of three's
   * geometries (`new gc.THREE.RingGeometry(…)`, a `THREE.Shape` outline, …) and draws
   * it with `graphic_mesh`, instead of pasting a glTF export for every shape `gc` lacks.
   */
  readonly THREE = THREE;

  constructor() {
    this.object3D = {};
    this.labels = {};
    this.rel_from_objects = {};
    this.rel_to_objects = {};
    this.labels_rel_from_objects = {};
    this.labels_rel_to_objects = {};
    this.labels_rel_middle_objects = {};
    this.return_instances = [];
    this.custom_variables = {};
  }

  /**
   * Apply an optional texture to a material. `map` is a data-URL produced by a vizRep
   * code string, which is why the guard also rejects the literal "undefined" such a
   * string can build. The base colour goes to white so the texture is not tinted.
   *
   * An image's pixels are sRGB. A texture not marked as such is taken as linear and
   * brightened again on the way to the screen, which washed every image out; marked,
   * it shows the colours of the image, matching a `color` given as a string.
   */
  private applyTextureMap(material: THREE.MeshBasicMaterial, map: string | undefined, options?: { alphaTest?: number }): void {
    if (!map || map == "undefined") return;

    const image = new Image();
    const texture = new THREE.Texture(image);
    texture.colorSpace = THREE.SRGBColorSpace;
    image.onload = () => {
      texture.needsUpdate = true;
    };
    image.src = map;

    if (options?.alphaTest !== undefined) material.alphaTest = options.alphaTest;
    material.map = texture;
    material.transparent = true;
    material.color.set("white");
  }

  /** Offset a freshly built primitive by the relative position its vizRep asked for. */
  private placeAt(object: THREE.Object3D, x_rel?: number, y_rel?: number, z_rel?: number): void {
    if (x_rel) object.position.x = x_rel;
    if (y_rel) object.position.y = y_rel;
    if (z_rel) object.position.z = z_rel;
  }

  async setVariable(name: string, value: any, instance_adaptable: boolean) {
    if (this.current_instance_object && instance_adaptable && this.current_instance_object.custom_variables) {
      const civ = this.current_instance_object.custom_variables as any;

      if (civ[name]) {
        this.custom_variables[name] = {
          value: civ[name].value,
          instance_adaptable: instance_adaptable,
          user_locked: civ[name].user_locked == true ? true : false,
        };
      } else {
        this.custom_variables[name] = {
          value: value,
          instance_adaptable: instance_adaptable,
          user_locked: false,
        };
      }
      civ[name] = this.custom_variables[name];
      this.logger.log("variable " + name + " value set to instance value: " + this.custom_variables[name].value, "info");
    } else {
      this.custom_variables[name] = {
        value: value,
        instance_adaptable: instance_adaptable,
        user_locked: false,
      };

      this.logger.log("variable " + name + " value set to " + value, "info");
    }
  }

  /**
   * A variable the vizRep never set answers undefined and is logged. It used to throw
   * "Cannot read properties of undefined (reading 'value')", which ended the run and
   * left the instance without any drawing at all.
   */
  async getVariableValue(name: string) {
    const variable = this.custom_variables[name];
    if (!variable) {
      this.logger.log(`vizRep reads variable '${name}', which it never set`, "error");
      return undefined;
    }
    return variable.value;
  }

  async getVariableInstance_adaptable(name: string) {
    const variable = this.custom_variables[name];
    if (!variable) {
      this.logger.log(`vizRep reads variable '${name}', which it never set`, "error");
      return undefined;
    }
    return variable.instance_adaptable;
  }

  //------------------------------------------------------------------------------------------------
  // deprecated function. Use expression.attrvalByInst instead
  //------------------------------------------------------------------------------------------------
  //this function gets the value from an attribute_instance based on the given arguments
  async dynval(attribute_uuid: UUID, assigned_instance_uuid: UUID) {
    return await this.expression.attrvalByInst(attribute_uuid, assigned_instance_uuid);
  }

  //this creates a craphic cube as object
  async graphic_cube(width: number, height: number, depth: number, color?: string, map?: string, x_rel?: number, y_rel?: number, z_rel?: number) {
    // One segment per side. The material is unlit, so more segments change nothing on
    // screen; 20 per side made every cube 4,800 triangles instead of 12, which every
    // render and every relation's edge raycast paid for.
    const geometry = new THREE.BoxGeometry(width, height, depth);
    const material = new THREE.MeshBasicMaterial();

    if (color) material.color.set(color);

    this.applyTextureMap(material, map);

    const box: THREE.Mesh = new THREE.Mesh(geometry, material);
    this.placeAt(box, x_rel, y_rel, z_rel);

    this.object3D[box.uuid] = box;

    //return only used for relations
    return box;
  }

  //this creates a craphic cube as object
  async graphic_plane(width: number, height: number, color?: string, map?: string, x_rel?: number, y_rel?: number, z_rel?: number) {
    // One segment, as for graphic_cube: 2 triangles instead of 800.
    const geometry = new THREE.PlaneGeometry(width, height);
    const material = new THREE.MeshBasicMaterial();

    if (color) material.color.set(color);

    this.applyTextureMap(material, map, { alphaTest: 0.1 });

    const plane: THREE.Mesh = new THREE.Mesh(geometry, material);
    //set position
    this.placeAt(plane, x_rel, y_rel, z_rel);

    this.object3D[plane.uuid] = plane;

    (plane.material as THREE.Material).side = THREE.DoubleSide;

    //return only used for relations
    return plane;
  }

  //this creates a graphic sphere
  async graphic_sphere(radius: number, withSegments: number, heightSegments: number, color?: string, map?: string, x_rel?: number, y_rel?: number, z_rel?: number) {
    const geometry = new THREE.SphereGeometry(radius, withSegments, heightSegments);
    const material = new THREE.MeshBasicMaterial();

    if (color) material.color.set(color);

    this.applyTextureMap(material, map);

    const sphere: THREE.Mesh = new THREE.Mesh(geometry, material);
    //set position
    this.placeAt(sphere, x_rel, y_rel, z_rel);

    this.object3D[sphere.uuid] = sphere;

    //return only used for relations
    return sphere;
  }

  //this creates a graphic cylinder
  async graphic_cylinder(
    radiusTop: number,
    radiusBottom: number,
    height: number,
    radialSegments: number,
    heightSegments: number,
    color?: string,
    map?: string,
    x_rel?: number,
    y_rel?: number,
    z_rel?: number,
    openEnded?: boolean,
    thetaStart?: number,
    thetaLength?: number,
  ) {
    const geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength);

    const material = new THREE.MeshBasicMaterial();

    if (color) material.color.set(color);

    this.applyTextureMap(material, map);

    const cylinder: THREE.Mesh = new THREE.Mesh(geometry, material);

    //set position
    this.placeAt(cylinder, x_rel, y_rel, z_rel);

    this.object3D[cylinder.uuid] = cylinder;

    //return only used for relations
    return cylinder;
  }

  //load a predefined gltf to the object
  //!! this must load async in the vizRep
  async graphic_gltf(objectString: string | ArrayBuffer, x_rel?: number, y_rel?: number, z_rel?: number, scale?: number[]) {
    const meshes: THREE.Mesh[] = [];
    const gltf = await new GLTFLoader().parseAsync(objectString, "");

    // Lit materials become Phong, which the scene's lights shade (glTF's PBR materials
    // look dark without an environment map). A material exported unlit
    // (KHR_materials_unlit, which loads as MeshBasicMaterial) stays as it is: its author
    // asked for flat colour, and turning it into Phong darkened e.g. the BPMN gateways.
    //https://stackoverflow.com/questions/61717393/how-do-i-convert-all-materials-in-a-loaded-gltf-from-mesh-basic-to-mesh-phong
    gltf.scene.traverse((child: any) => {
      if (!child.isMesh || child.material?.isMeshBasicMaterial) return;
      const prevMaterial = child.material;
      child.material = new THREE.MeshPhongMaterial();
      THREE.MeshBasicMaterial.prototype.copy.call(child.material, prevMaterial);
    });

    // The model is placed as a whole: the offset moves it, and an explicit `scale`
    // scales it about its own origin, multiplying whatever scale its nodes carry (the
    // flattened sphere of "Place" is a node with a z scale of 0.1). Each mesh then takes
    // its complete transform within the model, its parent nodes' included, because
    // `mergeOjects` composes only a mesh's own position, rotation and scale: a moved
    // parent node used to be ignored, and `scale` grew the parts without moving them apart.
    gltf.scene.position.set(finiteOr0(x_rel), finiteOr0(y_rel), finiteOr0(z_rel));
    if (scale && scale.length === 3) gltf.scene.scale.set(scale[0], scale[1], scale[2]);
    gltf.scene.updateMatrixWorld(true);

    const objects: any[] = [];
    this.metaUtility.findType(gltf.scene, "Mesh", objects);
    this.metaUtility.findType(gltf.scene, "SkinnedMesh", objects);

    for (const mesh of objects) {
      mesh.matrixWorld.decompose(mesh.position, mesh.quaternion, mesh.scale);
      this.object3D[mesh.uuid] = mesh;
      meshes.push(mesh);
    }
    return meshes;
  }

  //load an STL mesh to the object
  async graphic_stl(buffer: ArrayBuffer, scale?: number[], x_rel?: number, y_rel?: number, z_rel?: number, color?: string) {
    const loader = new STLLoader();
    const geometry = loader.parse(buffer);
    geometry.computeVertexNormals();

    const material = new THREE.MeshPhongMaterial({ color: color || "#b0b0b0" });
    const mesh = new THREE.Mesh(geometry, material);

    const effectiveScale = scale && scale.length === 3 ? scale : [1, 1, 1];
    mesh.scale.set(effectiveScale[0], effectiveScale[1], effectiveScale[2]);

    mesh.position.x = x_rel ? mesh.position.x + x_rel : mesh.position.x;
    mesh.position.y = y_rel ? mesh.position.y + y_rel : mesh.position.y;
    mesh.position.z = z_rel ? mesh.position.z + z_rel : mesh.position.z;

    this.object3D[mesh.uuid] = mesh;

    return [mesh];
  }

  /**
   * Draw any three.js geometry as part of the vizRep — the shapes `gc` has no function
   * for, built with `gc.THREE`:
   *
   *   await gc.graphic_mesh(new gc.THREE.RingGeometry(0.42, 0.45, 64), { color: '#00aa00' });
   *
   * `shape` is a geometry, styled by `style`, or a complete THREE.Mesh, which keeps its
   * own material (`style` is then ignored). The result is placed at (x_rel, y_rel, z_rel)
   * — added to a mesh's own position — merged into the instance like every other part,
   * and returned, so it can be rotated, made a button or a relation end.
   *
   * style: a colour, or
   * - color: as for graphic_cube (white when a texture is given)
   * - map: a texture, as a data URL
   * - opacity: 0..1, below 1 makes it see-through
   * - lit: true for a material the scene's lights shade (Phong); flat by default, like
   *   every other primitive
   * - doubleSided: visible from behind too; on by default, since most shapes drawn this
   *   way (circles, rings, outlines) are flat and would vanish when seen from the back
   *
   * Only meshes can be merged into an instance: anything else is logged and not drawn,
   * and an empty mesh comes back so the vizRep runs on.
   */
  async graphic_mesh(shape: THREE.BufferGeometry | THREE.Mesh, styleOrColor?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    const style = typeof styleOrColor === "string" ? { color: styleOrColor } : (styleOrColor ?? {});
    let mesh: THREE.Mesh;
    if ((shape as THREE.Mesh)?.isMesh) {
      mesh = shape as THREE.Mesh;
    } else if ((shape as THREE.BufferGeometry)?.isBufferGeometry && (shape as THREE.BufferGeometry).getAttribute("position")) {
      const material = style.lit ? new THREE.MeshPhongMaterial() : new THREE.MeshBasicMaterial();
      if (style.color) material.color.set(style.color);
      this.applyTextureMap(material as THREE.MeshBasicMaterial, style.map);
      if (typeof style.opacity === "number" && style.opacity < 1) {
        material.transparent = true;
        material.opacity = Math.max(0, style.opacity);
      }
      if (style.doubleSided !== false) material.side = THREE.DoubleSide;
      mesh = new THREE.Mesh(shape as THREE.BufferGeometry, material);
    } else {
      this.logger.log("vizRep: graphic_mesh needs a three.js geometry or mesh (e.g. new gc.THREE.CircleGeometry(1, 32)); nothing drawn", "error");
      return new THREE.Mesh();
    }

    mesh.position.x += finiteOr0(x_rel);
    mesh.position.y += finiteOr0(y_rel);
    mesh.position.z += finiteOr0(z_rel);
    this.object3D[mesh.uuid] = mesh;
    return mesh;
  }

  // ---------------------------------------------------------------------------------
  // Ready-made shapes. Each is graphic_mesh with a geometry built here, so a vizRep needs
  // no three.js for them, and they keep working whatever three.js renames. All take
  // their size first, then a style (a colour, or graphic_mesh's settings), then the
  // position relative to the instance; each returns the drawn mesh. The flat ones
  // (circle, rounded rectangle, shape) lie in the xy plane, facing the 2D camera, and
  // take two more settings in their style:
  // - outline: a border along their edge, drawn just in front of them ({ color, width,
  //   dash }, black and 0.03 wide unless given, or just a colour);
  // - depth: a thickness, which makes them a solid slab — their front stays where the
  //   flat shape was and the thickness goes backwards, so it shows in a tilted 3D or AR
  //   view (with `lit: true` its sides are shaded).
  // A dash is [dash length, gap length].
  // ---------------------------------------------------------------------------------

  /** A disc. */
  async graphic_circle(radius: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    if (!this.sizesAreValid("graphic_circle", { radius })) return new THREE.Mesh();
    const { depth, outline } = this.shapeOptions("graphic_circle", style);
    const geometry = depth ? fitUvsToBounds(extruded(new THREE.Shape().absarc(0, 0, radius, 0, Math.PI * 2, false), depth, 64)) : new THREE.CircleGeometry(radius, 64);
    const fill = await this.graphic_mesh(geometry, style, x_rel, y_rel, z_rel);
    if (outline) {
      const border = outline.dash
        ? ribbon(circlePoints(radius, 64), outline.width, true, outline.dash)
        : new THREE.RingGeometry(Math.max(radius - outline.width / 2, 0), radius + outline.width / 2, 64);
      await this.drawOutline(border, outline.color, fill);
    }
    return fill;
  }

  /** A flat ring between two radii: an outlined circle without its fill. */
  async graphic_ring(innerRadius: number, outerRadius: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    if (!this.sizesAreValid("graphic_ring", { outerRadius })) return new THREE.Mesh();
    if (!(innerRadius >= 0 && innerRadius < outerRadius)) {
      this.logger.log("vizRep: graphic_ring needs 0 <= innerRadius < outerRadius; nothing drawn", "error");
      return new THREE.Mesh();
    }
    return this.graphic_mesh(new THREE.RingGeometry(innerRadius, outerRadius, 64), style, x_rel, y_rel, z_rel);
  }

  /**
   * A cone, its tip pointing up (+y). As a relation's to-end (`rel_to_object`) its tip
   * points at the target: an arrowhead that, unlike a flat one, still shows when the line
   * is seen edge-on.
   */
  async graphic_cone(radius: number, height: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    if (!this.sizesAreValid("graphic_cone", { radius, height })) return new THREE.Mesh();
    return this.graphic_mesh(new THREE.ConeGeometry(radius, height, 32), style, x_rel, y_rel, z_rel);
  }

  /** A rectangle centred on its position, its corners rounded by `radius` (0 for square corners). */
  async graphic_rounded_rect(width: number, height: number, radius: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    if (!this.sizesAreValid("graphic_rounded_rect", { width, height })) return new THREE.Mesh();
    const { depth, outline } = this.shapeOptions("graphic_rounded_rect", style);
    const shape = roundedRectShape(width, height, finiteOr0(radius));
    const geometry = fitUvsToBounds(depth ? extruded(shape, depth, 12) : new THREE.ShapeGeometry(shape, 12));
    const fill = await this.graphic_mesh(geometry, style, x_rel, y_rel, z_rel);
    if (outline) await this.drawOutline(ribbon(outlinePoints(shape), outline.width, true, outline.dash), outline.color, fill);
    return fill;
  }

  /**
   * A filled shape with straight sides through `points` ([x, y] pairs, in order; at least
   * three), e.g. a diamond [[0, 1], [1, 0], [0, -1], [-1, 0]] or an arrow.
   */
  async graphic_shape(points: PointLike[], style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    const corners = Array.isArray(points) ? points.map(toVector3) : [];
    if (corners.length < 3 || corners.some((corner) => !corner)) {
      this.logger.log("vizRep: graphic_shape needs at least three points, as [x, y] pairs; nothing drawn", "error");
      return new THREE.Mesh();
    }
    const { depth, outline } = this.shapeOptions("graphic_shape", style);
    const flat = (corners as THREE.Vector3[]).map((corner) => new THREE.Vector3(corner.x, corner.y, 0));
    const shape = new THREE.Shape(flat.map((corner) => new THREE.Vector2(corner.x, corner.y)));
    const geometry = fitUvsToBounds(depth ? extruded(shape, depth, 12) : new THREE.ShapeGeometry(shape));
    const fill = await this.graphic_mesh(geometry, style, x_rel, y_rel, z_rel);
    if (outline) await this.drawOutline(ribbon(flat, outline.width, true, outline.dash), outline.color, fill);
    return fill;
  }

  /**
   * A line `width` wide through `points` ([x, y] or [x, y, z]), e.g. the divider of a
   * compartment. Repeating the first point at the end closes it. Unlike a relation's
   * line it is part of the instance's own drawing.
   */
  async graphic_polyline(points: PointLike[], width: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    const vertices = Array.isArray(points) ? points.map(toVector3) : [];
    if (vertices.length < 2 || vertices.some((vertex) => !vertex)) {
      this.logger.log("vizRep: graphic_polyline needs at least two points, as [x, y] pairs; nothing drawn", "error");
      return new THREE.Mesh();
    }
    if (!this.sizesAreValid("graphic_polyline", { width })) return new THREE.Mesh();
    const { dash } = this.shapeOptions("graphic_polyline", style);
    const path = vertices as THREE.Vector3[];
    const closed = path.length > 2 && path[0].equals(path[path.length - 1]);
    return this.graphic_mesh(ribbon(closed ? path.slice(0, -1) : path, width, closed, dash), style, x_rel, y_rel, z_rel);
  }

  /**
   * A ring that is round all the way around — a donut lying in the xy plane, so it faces
   * the 2D camera as a flat ring does, and still looks like a ring when the view is
   * tilted, where a flat ring turns into a thin ellipse. `radius` is the ring's, `tube`
   * the thickness of its rim. With `lit: true` it is shaded round.
   */
  async graphic_torus(radius: number, tube: number, style?: GraphicStyle, x_rel?: number, y_rel?: number, z_rel?: number): Promise<THREE.Mesh> {
    if (!this.sizesAreValid("graphic_torus", { radius, tube })) return new THREE.Mesh();
    return this.graphic_mesh(new THREE.TorusGeometry(radius, tube, 24, 64), style, x_rel, y_rel, z_rel);
  }

  /**
   * The shape settings of a style, checked: a `depth`, polyline `dash` and `outline` (with
   * its dash) in working order. One that is not is logged and left out — the shape is
   * drawn flat, or solid — rather than ending the vizRep.
   */
  private shapeOptions(method: string, style: GraphicStyle | undefined) {
    const settings = typeof style === "object" && style ? style : {};
    const checkedDash = (value: unknown, what: string): [number, number] | undefined => {
      if (value === undefined) return undefined;
      if (Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "number" && part > 0)) return [value[0], value[1]];
      this.logger.log(`vizRep: ${method} ${what} needs [dash length, gap length], both positive; drawn solid`, "error");
      return undefined;
    };
    let depth: number | undefined;
    if (settings.depth !== undefined) {
      if (typeof settings.depth === "number" && settings.depth > 0) depth = settings.depth;
      else this.logger.log(`vizRep: ${method} needs a positive depth (got ${String(settings.depth)}); drawn flat`, "error");
    }
    const outline = outlineOf(style);
    const outlineDash = typeof settings.outline === "object" && settings.outline ? settings.outline.dash : undefined;
    return {
      depth,
      dash: checkedDash(settings.dash, "dash"),
      outline: outline && { ...outline, dash: checkedDash(outlineDash, "outline dash") },
    };
  }

  /** True when every size is a positive number; logs the first that is not. */
  private sizesAreValid(method: string, sizes: Record<string, number>): boolean {
    for (const [name, value] of Object.entries(sizes)) {
      if (typeof value !== "number" || !(value > 0)) {
        this.logger.log(`vizRep: ${method} needs a positive ${name} (got ${String(value)}); nothing drawn`, "error");
        return false;
      }
    }
    return true;
  }

  /** A ready-made shape's outline: drawn with it, just in front of it. */
  private async drawOutline(geometry: THREE.BufferGeometry, color: string, fill: THREE.Mesh) {
    const outline = await this.graphic_mesh(geometry, color);
    outline.position.copy(fill.position);
    outline.position.z += 0.001;
  }

  //this creates a 3D text
  async graphic_text(
    x_rel: number,
    y_rel: number,
    z_rel: number,
    size: number,
    color: string,
    att: string,
    pos_name_x?: string,
    pos_name_y?: string,
    pos_name_z?: string,
    rx?: number,
    ry?: number,
    rz?: number,
    rw?: number,
  ) {
    //todo --> height is not used anymore

    // Create:
    const textMesh = new Text();
    textMesh.name = att + textMesh.uuid;
    textMesh.anchorX = "center";
    textMesh.anchorY = "middle";

    // Set properties to configure:
    textMesh.text = att;
    textMesh.fontSize = size;
    textMesh.color = new THREE.Color(color);

    // Update the rendering:
    textMesh.sync();

    // Where the label goes when no stored variables position it (attachText).
    textMesh.userData.offset = { x: finiteOr0(x_rel), y: finiteOr0(y_rel), z: finiteOr0(z_rel) };

    textMesh.userData.custom_variables = {};
    if (pos_name_x && pos_name_y && pos_name_z) {
      textMesh.userData.custom_variables[pos_name_x] = { value: x_rel, instance_adaptable: true, user_locked: false };
      textMesh.userData.custom_variables[pos_name_y] = { value: y_rel, instance_adaptable: true, user_locked: false };
      textMesh.userData.custom_variables[pos_name_z] = { value: z_rel, instance_adaptable: true, user_locked: false };
      // Which variables position the label, for attachText: by name, not by guessing.
      textMesh.userData.positionVariables = { x: pos_name_x, y: pos_name_y, z: pos_name_z };
    }

    if (!rx) rx = 0;
    if (!ry) ry = 0;
    if (!rz) rz = 0;
    if (!rw) rw = 1;

    // the name of the rotation variables should be taken from the method arguments
    // todo: must be extended
    textMesh.userData.custom_variables["rx"] = { value: rx, instance_adaptable: true, user_locked: false };
    textMesh.userData.custom_variables["ry"] = { value: ry, instance_adaptable: true, user_locked: false };
    textMesh.userData.custom_variables["rz"] = { value: rz, instance_adaptable: true, user_locked: false };
    textMesh.userData.custom_variables["rw"] = { value: rw, instance_adaptable: true, user_locked: false };

    this.labels[textMesh.uuid] = textMesh;

    //return only used for relations
    return textMesh;
  }

  //this creates a 3D object that is a clickable button
  async graphic_button(object: THREE.Mesh | THREE.Mesh[], expression?: string) {
    //check if THREE.Mesh or THREE.Mesh[] is passed
    if (Array.isArray(object)) {
      for (const obj of object) {
        obj.userData.isButton = true;
        obj.userData.expression = expression;

        // delete the key obj.uuid from object3D
        delete this.object3D[obj.uuid];
        // add the object to the button3D object
        this.button3D[obj.uuid] = obj;
      }
    } else {
      object.userData.isButton = true;
      object.userData.expression = expression;

      // delete the key obj.uuid from object3D
      delete this.object3D[object.uuid];
      // add the object to the button3D object
      this.button3D[object.uuid] = object;
    }

    this.logger.log("button created with expression: " + expression, "info");
    return object;
  }

  //this creates a 3D line
  //this was changed in July21 to Line2 since we can create thick lines with Line2
  //function setPos was also updated
  async rel_graphic_line(color: string, line_width: number, dashed: boolean, dash_scale: number, dash_size: number, gap_size: number) {
    const positions: number[] = [];

    positions.push(0, 0, 0);

    const geometry: LineGeometry = new LineGeometry();
    geometry.setPositions(positions);

    const material: LineMaterial = new LineMaterial({
      color: color as unknown as number,
      linewidth: line_width * 10, // in meter
      //vertexColors: true,
      //resolution:  new THREE.Vector2(window.innerWidth * 10,window.innerHeight * 10),
      dashed: dashed,
      dashScale: dash_scale,
      dashSize: dash_size,
      gapSize: gap_size,
      alphaToCoverage: false,
      //problem fix -> this ensures that the line is not in front
      depthTest: true,
      worldUnits: true,
    });

    const line: Line2 = new Line2(geometry, material);
    await line.computeLineDistances();
    line.scale.set(1, 1, 1);

    // Middle labels and buttons follow the line's middle once the animator routes it.
    this.followMidpoint(line);

    //set uuid of mesh to class_instance_uuid
    line.uuid = await this.instanceUtility.get_current_class_instance_uuid();
    this.logger.log("class_instance uuid " + line.uuid + " maped with three.object3d uuid in gc.rel_graphic_line", "info");

    // The line goes into the scene and the animator's update list in drawVizRep_rel, when
    // it is drawn — not here: a redraw also runs this, and its line only lends its style
    // to the line already on the canvas (updateVizRepRelClass). Added here, every redraw
    // left one more line in the scene and in updateLinesArray.

    //add line to gc.object3D object
    //this is also how the caller gets the line back: drawVizRep_rel() returns
    //object3D[current class_instance uuid], i.e. exactly this line. It is deliberately
    //NOT published on globalStateObject.activeStateLine — that field means "the line the
    //local user is currently drawing", and a draw triggered by a peer's change or by a
    //scene load would overwrite the half-drawn line the user is holding.
    this.object3D[line.uuid] = line;

    //set start, end object array to empty (init)
    line.userData.relObj = [];
  }

  //this is the function that defines a object for the from end of a relation (can be called multiple times)
  //takes a gc visual object as argument
  async rel_from_object(object: THREE.Mesh) {
    //sets the object to the gc object with all from objects
    this.rel_from_objects[object.uuid] = object;
  }

  /** Merges everything collected by `rel_from_object()` into the relation's from-end. */
  async rel_merge_from_objects() {
    this.rel_from_objects = await this.mergeRelationEnd(this.rel_from_objects);
  }

  //this is the function that defines a object for the to end of a relation (can be called multiple times)
  //takes a gc visual object as argument
  async rel_to_object(object: THREE.Mesh) {
    //sets the object to the gc object with all to objects
    this.rel_to_objects[object.uuid] = object;
  }

  /** Merges everything collected by `rel_to_object()` into the relation's to-end. */
  async rel_merge_to_objects() {
    this.rel_to_objects = await this.mergeRelationEnd(this.rel_to_objects);
  }

  /**
   * Collapse one end of a relation (an arrow head, a diamond, ...) into a single mesh
   * carrying the relation instance's uuid, and cache its bounding-box size in
   * `userData.boxParameter` — the animator reads that size to shift the end back off
   * the object the line points at.
   */
  private async mergeRelationEnd(objects: custom_object): Promise<custom_object> {
    const merged: THREE.Mesh = await this.mergeOjects(Object.values(objects));
    merged.uuid = await this.instanceUtility.get_current_class_instance_uuid();

    merged.geometry.computeBoundingBox();
    const box = new THREE.Box3().copy(merged.geometry.boundingBox!).applyMatrix4(merged.matrixWorld);
    const boxParameter = new THREE.Vector3();
    box.getSize(boxParameter);
    merged.userData.boxParameter = boxParameter;

    return { [merged.uuid]: merged };
  }

  async rel_graphic_text_from(object: THREE.Mesh) {
    this.labels_rel_from_objects[object.uuid] = object;
  }
  async rel_graphic_text_middle(object: THREE.Mesh) {
    this.labels_rel_middle_objects[object.uuid] = object;
  }
  async rel_graphic_text_to(object: THREE.Mesh) {
    this.labels_rel_to_objects[object.uuid] = object;
  }

  /**
   * Merge a vizRep's objects into one mesh: each object's position, rotation and scale is
   * baked into a copy of its geometry, and each keeps its own material (one geometry
   * group per object). The objects themselves are left as the vizRep made them.
   *
   * A vizRep freely mixes geometries that mergeGeometries refuses to combine — primitives
   * are indexed, STL meshes are not, glTF meshes come with or without uvs or vertex
   * colours — so they are made compatible first (`compatibleGeometries`). Before, any
   * such mix merged into a null geometry, which broke every frame of the canvas, and an
   * attribute one object lacked was borrowed from another object with a different
   * vertex count, which shifted the uvs and colours of everything after it.
   */
  async mergeOjects(loadedObjects: THREE.Mesh[]) {
    const mergedMesh = new THREE.Mesh();
    // An object without vertices (an empty mesh) has nothing to merge.
    const drawable = loadedObjects.filter((object) => object.geometry?.getAttribute("position"));
    if (drawable.length === 0) return mergedMesh;

    const geometries = drawable.map((object) =>
      object.geometry.clone().applyMatrix4(new THREE.Matrix4().compose(object.position, object.quaternion, object.scale)),
    );
    const merged = mergeGeometries(compatibleGeometries(geometries), true);
    if (!merged) {
      this.logger.log("vizRep: its objects could not be merged into one mesh, so it is drawn empty", "error");
      return mergedMesh;
    }
    mergedMesh.geometry = merged;
    mergedMesh.material = drawable.map((object) => object.material) as THREE.Material[];
    return mergedMesh;
  }

  async getMergedObjects() {
    //this are the objects that have been calculated from the metafunction
    const loadedObjects: THREE.Mesh[] = Object.values(this.object3D) as unknown as THREE.Mesh[]; // --> should be mesh

    const mergedMesh = await this.mergeOjects(loadedObjects);
    //this.object3D = {};
    return mergedMesh;
  }

  async drawButtons(toAttach: THREE.Mesh) {
    //this are the objects that have been calculated from the metafunction
    const loadedObjects: THREE.Mesh[] = Object.values(this.button3D) as unknown as THREE.Mesh[]; // --> should be mesh
    for (const object of loadedObjects) {
      toAttach.add(object);
      this.globalObjectInstance.buttonObjects.push(object);
    }

    this.button3D = {};
  }

  async removeButtons(parentMesh: THREE.Mesh) {
    // Over a copy: deleteObject takes each button out of `children`, and iterating the
    // live array skipped the button after every one removed.
    for (const child of [...parentMesh.children]) {
      // if the child is a button
      if (child.userData.isButton) {
        // remove the button from the scene
        await this.deleteObject(child as THREE.Mesh);
      }
    }
  }

  async drawVizRep(position: THREE.Vector3, class_instance: ClassInstance) {
    const mergedMesh = await this.getMergedObjects();

    const object = await this.insertObjectToScene(
      class_instance.uuid,
      mergedMesh,
      position.x,
      position.y,
      position.z,
      class_instance.rotation ? class_instance.rotation.x : 0,
      class_instance.rotation ? class_instance.rotation.y : 0,
      class_instance.rotation ? class_instance.rotation.z : 0,
      class_instance.rotation ? class_instance.rotation.w : 1,
      "class",
    );

    //set custom variables which are independent of labels
    await this.setCustomVariables(class_instance);

    await this.drawButtons(mergedMesh);

    await this.drawLabels(mergedMesh);

    await this.setScale(mergedMesh, class_instance);

    //reset gc
    await this.resetInstance();

    return object;
  }

  // Update the VizRep for classes.
  async updateVizRepClass(class_instance: ClassInstance) {
    const mergedMesh = await this.getMergedObjects();
    // Retrieve the class instance from the scene
    const classObjectToUpdate: THREE.Mesh = (await this.globalObjectInstance.scene.getObjectByProperty("uuid", class_instance.uuid)) as THREE.Mesh;
    // There is nothing to update when the instance is no longer drawn — a refresh that
    // was in flight while the scene was rebuilt (a rolled-back save re-imports it) finds
    // no object, where it used to throw "Cannot set properties of undefined (setting
    // 'geometry')". The next draw pass renders the instance from scratch anyway.
    if (!classObjectToUpdate) {
      this.logger.log(`no drawn object for class instance ${class_instance.uuid}, vizrep update skipped`, "close");
      await this.resetInstance();
      return;
    }
    // Update the geometry and material of the object.
    classObjectToUpdate.geometry = mergedMesh.geometry;
    classObjectToUpdate.material = mergedMesh.material;
    // Remove and redraw the labels of the object.

    await this.removeLabels(classObjectToUpdate);
    await this.removeButtons(classObjectToUpdate);

    await this.drawButtons(classObjectToUpdate);

    await this.drawLabels(classObjectToUpdate);
    // The object on the canvas, which holds the new labels: `mergedMesh` only lent it its
    // geometry. Scaling that one left the new labels at the object's scale — a label of
    // an object scaled 2x came back twice its size after every redraw.
    await this.setScale(classObjectToUpdate, class_instance);
    await this.resetInstance();
  }

  async drawVizRepPort(position: THREE.Vector3, port_instance: PortInstance) {
    const mergedMesh = await this.getMergedObjects();

    const object = await this.insertObjectToScene(
      port_instance.uuid,
      mergedMesh,
      position.x,
      position.y,
      position.z,
      port_instance.rotation ? port_instance.rotation.x : 0,
      port_instance.rotation ? port_instance.rotation.y : 0,
      port_instance.rotation ? port_instance.rotation.z : 0,
      port_instance.rotation ? port_instance.rotation.w : 1,
      "port",
    );

    //we do not do that here since it overwrites the custom variables of the port_instance
    // await this.setCustomVariables(port_instance);

    // A port's buttons, as a class's: they used to be dropped silently.
    await this.drawButtons(mergedMesh);

    await this.drawLabels(mergedMesh);

    await this.setScale(mergedMesh, port_instance);

    //reset gc
    await this.resetInstance();
    return object;
  }

  async updateVizRepPort(port_instance: PortInstance) {
    const mergedMesh = await this.getMergedObjects();

    // Retrieve the port instance object from the scene
    const portObjectInScene = this.globalObjectInstance.scene.getObjectByProperty("uuid", port_instance.uuid) as THREE.Mesh;

    // Same as updateVizRepClass: a port that is no longer drawn has no geometry to
    // update, and dereferencing it would throw instead of skipping the refresh.
    if (!portObjectInScene) {
      this.logger.log(`no drawn object for port instance ${port_instance.uuid}, vizrep update skipped`, "close");
      await this.resetInstance();
      return;
    }

    // Update the geometry and material of the object.
    portObjectInScene.geometry = mergedMesh.geometry;
    portObjectInScene.material = mergedMesh.material;

    // Remove and redraw the labels and buttons of the object.
    await this.removeLabels(portObjectInScene);
    await this.removeButtons(portObjectInScene);
    await this.drawButtons(portObjectInScene);
    // to test if this should be specific for ports. now it is written to class_instance
    await this.drawLabels(portObjectInScene);
    // As for classes: the new labels take the inverse of the port's scale.
    await this.setScale(portObjectInScene, port_instance);

    await this.resetInstance();
  }

  //set custom variables
  async setCustomVariables(objectInstance: ObjectInstance) {
    //set custom variables
    for (const [key, value] of Object.entries(this.custom_variables)) {
      if (value.instance_adaptable == true && value.user_locked == false) {
        (objectInstance.custom_variables as any)[key] = value;
        this.logger.log("variable " + key + " value set to custom_variables: " + value.value, "info");
      }
    }
  }

  //function draws labels to object
  async drawLabels(parentObject: THREE.Mesh) {
    const loadedTextArray = Object.values(this.labels);

    for (const textObject of loadedTextArray) {
      // if class_instance context
      if (this.globalObjectInstance.current_class_instance && !this.globalObjectInstance.current_port_instance) {
        const cci_vars = this.globalObjectInstance.current_class_instance.custom_variables as any;
        // if the keys are in both the last wins
        this.globalObjectInstance.current_class_instance.custom_variables = { ...textObject.userData.custom_variables, ...cci_vars };
        // search in this.globalObjectInstance.current_class_instance.custom_variables for each key that is in textObject.userData.custom_variables and replace the value
        for (const key in textObject.userData.custom_variables) {
          if ((this.globalObjectInstance.current_class_instance.custom_variables as any)[key]) {
            textObject.userData.custom_variables[key].value = (this.globalObjectInstance.current_class_instance.custom_variables as any)[key].value;
          }
        }

        parentObject.userData.custom_variables = this.globalObjectInstance.current_class_instance.custom_variables;
      }
      // else check if port_instance context
      else if (this.globalObjectInstance.current_port_instance) {
        const cpi_vars = this.globalObjectInstance.current_port_instance.custom_variables as any;
        // if the keys are in both the last wins
        this.globalObjectInstance.current_port_instance.custom_variables = { ...textObject.userData.custom_variables, ...cpi_vars };
        // search in this.globalObjectInstance.current_port_instance.custom_variables for each key that is in textObject.userData.custom_variables and replace the value
        for (const key in textObject.userData.custom_variables) {
          if ((this.globalObjectInstance.current_port_instance.custom_variables as any)[key]) {
            textObject.userData.custom_variables[key] = (this.globalObjectInstance.current_port_instance.custom_variables as any)[key];
          }
        }

        parentObject.userData.custom_variables = this.globalObjectInstance.current_port_instance.custom_variables;
      }

      await this.attachText(textObject as THREE.Mesh, parentObject);
      this.globalObjectInstance.dragObjects.unshift(textObject as THREE.Mesh);
    }
  }

  //function removes labels from object
  async removeLabels(object: THREE.Mesh) {
    //we remove labels from scene

    if (object.userData.Label) {
      //if there are labels on the object, we delete them
      await Promise.all(
        object.userData.Label.map(async (label: THREE.Mesh) => {
          await this.deleteObject(label);
        }),
      );
      //we remove labels from parent object userData
      object.userData.Label = [];
    }
  }

  // create TextMesh and add it to the scene.
  // Add to the parent object a reference to UserData to iterate and update Labels
  //update august 21 --> text is added to parent (attach) instead of added to scene
  async attachText(textObject: THREE.Mesh, toAttach: THREE.Object3D) {
    //globalObjectInstance.scene.add(textObject);
    toAttach.add(textObject);

    if (!toAttach.userData.Label) {
      toAttach.userData.Label = [];
    }
    toAttach.userData.Label.push(textObject);

    // The label goes where its position variables say — the variables named in
    // graphic_text, which also hold where the user dragged it — or else where graphic_text
    // put it. The variables used to be found by guessing: the first key containing "rel"
    // and "y" was taken for y, so `type_x_rel` (t-y-pe) set the y of a "type" label.
    const variables = textObject.userData.custom_variables;
    const names = textObject.userData.positionVariables as { x: string; y: string; z: string } | undefined;
    const offset = textObject.userData.offset ?? { x: 0, y: 0, z: 0 };
    const stored = (name: string | undefined, fallback: number) => {
      const value = name ? Number(variables[name]?.value) : NaN;
      return Number.isFinite(value) ? value : fallback;
    };
    textObject.position.set(stored(names?.x, offset.x), stored(names?.y, offset.y), stored(names?.z, offset.z));

    //else if rotation delivered by vizRep, set rotation
    if (
      textObject.userData.custom_variables.rx.value != undefined &&
      textObject.userData.custom_variables.ry.value != undefined &&
      textObject.userData.custom_variables.rz.value != undefined &&
      textObject.userData.custom_variables.rw.value != undefined &&
      (textObject.userData.custom_variables.rx.value != 0 ||
        textObject.userData.custom_variables.ry.value != 0 ||
        textObject.userData.custom_variables.rz.value != 0 ||
        textObject.userData.custom_variables.rw.value != 1)
    ) {
      textObject.quaternion.x = textObject.userData.custom_variables.rx.value;
      textObject.quaternion.y = textObject.userData.custom_variables.ry.value;
      textObject.quaternion.z = textObject.userData.custom_variables.rz.value;
      textObject.quaternion.w = textObject.userData.custom_variables.rw.value;
    }

    //The text label is added to the dragObject, if the parent is a line.
    //this enables the dragging function of line labels
    if (textObject.parent!.type == "Line2") {
      this.globalObjectInstance.dragObjects.unshift(textObject);
    }
  }

  /**
   * Keep `follower` (a middle label, a button) at the line's middle, offset by `offset`.
   *
   * The animator writes `line.userData.midPoint` whenever it re-routes the line; the
   * accessor installed on the first call moves every follower still on the line, and
   * places a new follower at once when the middle is already known (a redraw). It used
   * to be redefined for each label, bound to that one label: with two middle labels
   * the first stayed at the world origin. Called without a follower, it only installs
   * the accessor.
   */
  private followMidpoint(line: THREE.Object3D, follower?: THREE.Object3D, offset?: { x: number; y: number; z: number }) {
    const userData = line.userData as { midPoint?: THREE.Vector3; _midpointFollowers?: { object: THREE.Object3D; offset: THREE.Vector3 }[] };
    if (!userData._midpointFollowers) {
      let midPoint: THREE.Vector3 | undefined = userData.midPoint;
      const followers: { object: THREE.Object3D; offset: THREE.Vector3 }[] = [];
      const place = (f: { object: THREE.Object3D; offset: THREE.Vector3 }) => midPoint && f.object.position.copy(midPoint).add(f.offset);
      // Not enumerable: userData is serialised as JSON, and this holds three.js objects.
      Object.defineProperty(userData, "_midpointFollowers", { value: followers, enumerable: false, configurable: true });
      Object.defineProperty(userData, "midPoint", {
        get: () => midPoint,
        set: (value: THREE.Vector3) => {
          midPoint = value;
          // A follower removed from the line (a redraw replaced it) is dropped.
          for (let i = followers.length - 1; i >= 0; i--) if (followers[i].object.parent !== line) followers.splice(i, 1);
          followers.forEach(place);
        },
        configurable: true,
        enumerable: true,
      });
    }
    if (!follower) return;
    const entry = { object: follower, offset: new THREE.Vector3(finiteOr0(offset?.x), finiteOr0(offset?.y), finiteOr0(offset?.z)) };
    userData._midpointFollowers!.push(entry);
    if (userData.midPoint) follower.position.copy(userData.midPoint).add(entry.offset);
  }

  /** Draws the relation and returns ITS line — the caller decides what to do with it. */
  async drawVizRep_rel(): Promise<Line2> {
    const uuid = await this.instanceUtility.get_current_class_instance_uuid();
    const line: Line2 = this.object3D[uuid];

    // Both ends, always: the animator places children[0] and children[1] on every frame
    // and threw on every frame when a vizRep drew only the line. An end the vizRep did
    // not ask for is an empty mesh, which shows nothing and takes no room.
    await this.rel_merge_from_objects();
    line.add(Object.values(this.rel_from_objects)[0]);
    await this.rel_merge_to_objects();
    line.add(Object.values(this.rel_to_objects)[0]);

    await this.attachRelationLabelsAndButtons(line);

    this.globalObjectInstance.scene.add(line);
    this.globalObjectInstance.updateLinesArray.push(line);

    //reset gc
    await this.resetInstance();

    return line;
  }

  /**
   * The labels and buttons of a relation's vizRep run: from / to labels on the two ends,
   * middle labels and buttons on the line, following its middle.
   */
  private async attachRelationLabelsAndButtons(line: Line2) {
    for (const label of Object.values(this.labels_rel_from_objects)) await this.attachText(label as THREE.Mesh, line.children[0]);
    for (const label of Object.values(this.labels_rel_to_objects)) await this.attachText(label as THREE.Mesh, line.children[1]);
    for (const label of Object.values(this.labels_rel_middle_objects)) {
      await this.attachText(label as THREE.Mesh, line);
      this.followMidpoint(line, label as THREE.Object3D, (label as THREE.Object3D).userData.offset);
    }
    // A button sits where its vizRep put it relative to the line's middle, the one place
    // on a relation that is not one of its ends. Its parent is the line, which carries the
    // relation's uuid, so a click runs its expression against the relation.
    for (const button of Object.values(this.button3D) as THREE.Mesh[]) {
      const offset = button.position.clone();
      line.add(button);
      this.globalObjectInstance.buttonObjects.push(button);
      this.followMidpoint(line, button, offset);
    }
    this.button3D = {};
  }

  /**
   * Redraw a relation after its vizRep ran again.
   *
   * The line on the canvas stays: its route — the geometry — is the animator's work, and
   * the animator only rebuilds it when the route changes. This used to hand the line the
   * re-run's own geometry instead, a single point, which the animator then kept because
   * nothing had moved: the line vanished until one of its ends was dragged. From the
   * re-run it takes what the vizRep decides — the line's material (colour, width,
   * dashes), the two ends, labels and buttons.
   */
  async updateVizRepRelClass(relationclass_instance: RelationclassInstance) {
    const rerunLine = this.object3D[relationclass_instance.uuid] as Line2 | undefined;
    const drawnLine = this.globalObjectInstance.scene.children.find(
      (child) => child.uuid === relationclass_instance.uuid && (child as Line2).isLine2 && child !== rerunLine,
    ) as Line2 | undefined;
    // As for classes and ports: nothing to update when the relation is no longer drawn.
    if (!drawnLine) {
      this.logger.log(`no drawn line for relation instance ${relationclass_instance.uuid}, vizrep update skipped`, "close");
      await this.resetInstance();
      return;
    }

    await this.rel_merge_from_objects();
    await this.rel_merge_to_objects();
    replaceRelationEnd(drawnLine.children[0] as THREE.Mesh | undefined, this.rel_from_objects[relationclass_instance.uuid]);
    replaceRelationEnd(drawnLine.children[1] as THREE.Mesh | undefined, this.rel_to_objects[relationclass_instance.uuid]);

    if (rerunLine) {
      const previous = drawnLine.material;
      drawnLine.material = rerunLine.material;
      previous.dispose();
      rerunLine.geometry.dispose();
    }

    await this.removeLabels(drawnLine);
    await this.removeLabels(drawnLine.children[0] as THREE.Mesh);
    await this.removeLabels(drawnLine.children[1] as THREE.Mesh);
    await this.removeButtons(drawnLine as unknown as THREE.Mesh);
    await this.attachRelationLabelsAndButtons(drawnLine);

    await this.resetInstance();
  }

  async resetInstance() {
    this.object3D = {};
    this.labels = {};
    this.rel_from_objects = {};
    this.rel_to_objects = {};
    this.labels_rel_from_objects = {};
    this.labels_rel_to_objects = {};
    this.labels_rel_middle_objects = {};
    this.attached_ports = {};
    this.button3D = {};
    this.current_instance_object = null as any;
  }

  //this attaches the port physically to the parent object and sets the relative position
  //it adds the port object to the global dragObjects array to make them draggable.
  async attachPort(portObject: THREE.Mesh, toAttach: THREE.Mesh) {
    toAttach.add(portObject);
    toAttach.geometry.computeBoundingBox();
    const box = toAttach.geometry.boundingBox!;

    //creates the update function to make sure that a port cannot be outside of an parent object
    portObject.userData.limit = {
      min: box.min,
      max: box.max,
    };
    portObject.userData.update = function () {
      portObject.position.clamp(portObject.userData.limit.min, portObject.userData.limit.max);
      // portObject.userData["x_rel"] = portObject.position.x;
      // portObject.userData["y_rel"] = portObject.position.y;
      // portObject.userData["z_rel"] = portObject.position.z;
    };

    portObject.userData.update();
  }

  async setScale(object: THREE.Object3D, instance: ObjectInstance) {
    const custom_variables = instance.custom_variables as any;
    if (custom_variables["scale"]) {
      const scale = custom_variables["scale"] as THREE.Vector3;
      this.logger.log("Set Scale: set scale for object :" + object.uuid + " to " + JSON.stringify(scale), "info");
      object.scale.set(scale.x, scale.y, scale.z);
    } else {
      custom_variables["scale"] = object.scale;
    }

    // Labels and buttons keep their own size whatever the parent's: each child is scaled
    // by the inverse of the parent's scale, and one carrying a scale of its own keeps that
    // (as the scale gizmo does; the check here looked for a key named "key"). Attached
    // ports are left alone: each is an instance sized by its own setScale. Only direct
    // children: walking the whole tree also gave a port's labels the inverse of the
    // CLASS's scale, on top of the port's own.
    const ports = new Set(((instance as ClassInstance).port_instance ?? []).map((port) => port.uuid));
    for (const child of object.children) {
      if (ports.has(child.uuid)) continue;
      const ownScale = child.userData?.custom_variables?.["scale"];
      if (ownScale) child.scale.set(ownScale.x, ownScale.y, ownScale.z);
      else child.scale.set(1 / object.scale.x, 1 / object.scale.y, 1 / object.scale.z);
    }
  }

  /**
   * Put a finished object into the scene at the given pose and make it draggable.
   *
   * `type` ("class" / "port" / "bendpoint") is part of the historical signature and is
   * kept for vizRep strings that pass it; nothing branches on it any more.
   */
  async insertObjectToScene(class_instance_uuid: UUID, object: THREE.Mesh, x: number, y: number, z: number, rx: number, ry: number, rz: number, rw: number, type?: string) {
    //set THREE.Object3D.uuid to the uuid of the class_instance for a direct mapping
    object.uuid = class_instance_uuid;
    this.logger.log("class_instance uuid " + class_instance_uuid + " maped with three.object3d uuid", "info");

    //position of object
    object.position.x = x;
    object.position.y = y;
    object.position.z = z;

    object.setRotationFromQuaternion(new THREE.Quaternion(rx, ry, rz, rw));

    this.globalObjectInstance.scene.add(object);

    //push to dragObjects Array
    this.globalObjectInstance.dragObjects.unshift(object);
    return object;
  }

  /**
   * The single place an object leaves the scene graph, so it is also where the
   * transform gizmo has to let go of it: three's TransformControls dereferences
   * `object.parent` every frame and logs "The attached 3D object must be a part of the
   * scene graph" for as long as it points at a detached object. A delete is a chain of
   * awaited HTTP calls, so the render loop draws many frames between the removal here
   * and whatever detaches later — every one of them used to log that error.
   */
  async deleteObject(object: THREE.Mesh) {
    if (!object) return;

    this.detachTransformControlsFrom(object);

    //remove from scene
    object.parent?.remove(object);

    // Over a copy: deleting a child takes it out of `children`, and iterating the live
    // array skipped every second child — its labels and buttons stayed in dragObjects and
    // buttonObjects, pickable, after the object was gone.
    for (const child of [...object.children]) {
      await this.deleteObject(child as THREE.Mesh);
    }

    //remove from dragObjects Array
    const index = this.globalObjectInstance.dragObjects.indexOf(object);
    if (index > -1) {
      this.globalObjectInstance.dragObjects.splice(index, 1);
    }

    //remove from buttonObjects Array
    const index2 = this.globalObjectInstance.buttonObjects.indexOf(object);
    if (index2 > -1) {
      this.globalObjectInstance.buttonObjects.splice(index2, 1);
    }

    //dispose all Objects for Memory reasons
    try {
      object.geometry.dispose();
    } catch {
      this.logger.log("no geometry to delete", "close");
    }
    try {
      //typedef not complete
      const mat: any = object.material;
      mat.dispose();
    } catch {
      this.logger.log("no material to delete", "close");
    }
  }

  /**
   * Let the transform gizmo go before `object` (or anything under it) is unparented.
   * The gizmo may be holding a CHILD of what is being deleted — a label or a port is
   * attached directly — so the whole subtree is checked, not just the object itself.
   */
  private detachTransformControlsFrom(object: THREE.Object3D): void {
    const controls = this.globalObjectInstance.transformControls;
    const attached = controls?.object;
    if (!attached) return;
    for (let node: THREE.Object3D | null = attached; node; node = node.parent) {
      if (node === object) {
        controls.detach();
        return;
      }
    }
  }

  //update vizRep
  async updateVizRep(instanceToUpdate: ObjectInstance) {
    //if relationInstance
    if (instanceToUpdate instanceof RelationclassInstance) {
      await this.updateVizRepRelClass(instanceToUpdate);
    }
    //else if the instanceToUpdate is a classInstance
    else if (instanceToUpdate instanceof ClassInstance) {
      await this.updateVizRepClass(instanceToUpdate);
    }
    //else if portInstance
    else if (instanceToUpdate instanceof PortInstance) {
      await this.updateVizRepPort(instanceToUpdate);
    }
  }

  /**
   * Runs the vizRep function with the provided vizRep code.
   *
   * Given the instance being drawn, the run is tracked: the vizRep reads the model through
   * a stand-in for `expression` that records what it read (see vizrep-reads), which is
   * what decides later whether a change redraws this instance. Every draw of an instance
   * passes it; without one, the run is simply not tracked.
   *
   * @param vizRepCode The vizRep code to be executed.
   * @param instance The instance being drawn.
   */
  async runVizRepFunction(vizRepCode: string, instance?: ObjectInstance) {
    const vizRepFunction = await this.metaUtility.parseMetaFunction(vizRepCode);
    if (!instance) {
      await vizRepFunction(this);
      return;
    }

    const run = vizRepReads.tracking(expressionUtility, instance);
    this.expression = run.expression;
    try {
      await vizRepFunction(this);
    } finally {
      // Back to the plain API, not to whatever was installed before: two runs that
      // overlapped on this context could otherwise leave a finished run's stand-in in place.
      this.expression = expressionUtility;
      run.done();
    }
  }
}

// Module singleton — one shared instance.
export const graphicContext = new GraphicContext();

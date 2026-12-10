import { AttributeInstance, ClassInstance, ObjectInstance, PortInstance, RelationclassInstance, SceneInstance, UUID } from "@gds";
import { globalObject } from "@/engine/global-definition";
import { instanceUtility } from "./instance-utility";
import { eventBus } from "./event-bus";
import { metaUtility } from "./meta-utility";
import { fileUtility } from "./file-utility";
import { logger } from "./logger";
import { referenceTarget } from "@/resources/util/scene-walk";
import { applyScale, portUuidsOf } from "@/resources/util/object-scale";
import { getTransformState as transformStateOf, type TransformState } from "@/engine/transform-state";
import { markActiveSceneDirty, publishLocalChange } from "@/resources/collaboration/local-change-publisher";
import type { LocalChangeType } from "@/resources/collaboration/y-mapping";
import type { SnackbarSeverity } from "@/resources/store/logStore";
import { useSelectionStore } from "@/resources/store/selectionStore";
import * as THREE from "three";

/** How long a redraw request waits on an in-flight update before going ahead anyway. */
const CLAIM_VIZREP_TIMEOUT_MS = 2000;

const SNACKBAR_SEVERITIES: readonly string[] = ["error", "warning", "info", "success"] satisfies SnackbarSeverity[];

/** Stored code passes plain strings; only the snackbar's own severities get through. */
function isSnackbarSeverity(severity: string): severity is SnackbarSeverity {
  return SNACKBAR_SEVERITIES.includes(severity);
}

/**
 * The `gc.expression.*` API that stored vizRep and mechanism code strings call.
 *
 * Like `graphic-context`, the method surface is a contract with code held in the
 * database: names and parameter order must not change, and methods are kept even when
 * nothing in this repository calls them.
 *
 * The `attrval*` family reads attribute values (by meta uuid, by meta name, or for an
 * arbitrary instance) and `setAttrvalByInstanceUUID` writes one as the attribute window
 * does, the relation helpers walk incoming and outgoing relations, and
 * the `checkForVisualizationUpdate*` pair asks the vizRep pipeline for a redraw. The
 * `set{Position,Rotation,Scale}ByInstanceUUID` setters place class and port instances
 * (`setRotationInDegreesByInstanceUUID` takes angles instead of a quaternion), and
 * `getTransformState` tells whether someone is transforming one right now.
 * `deleteInstanceByUUID` deletes a class or relation instance as the Delete key does.
 * `log` writes to the log window and `notify` shows the snackbar, each only that.
 */
export class ExpressionUtility {
  private globalObjectInstance = globalObject;
  private instanceUtility = instanceUtility;
  private eventAggregator = eventBus;
  private metaUtility = metaUtility;
  private fileUtility = fileUtility;

  /**
   * Calls the value of the attribute instance in the local client based on the UUID of the meta attribute.
   * The context is the current class instance.
   *
   * @param {string} UUID - The UUID of the meta attribute.
   * @returns {Promise<string>} - A promise resolving to the value of the attributInstance.
   */
  async attrval(attrUUID: string): Promise<string | undefined> {
    const current_class_instance = this.globalObjectInstance.current_class_instance;
    let attributeInstances = await this.instanceUtility.getAttributeInstanceFromClassInstance(
      attrUUID,
      current_class_instance?.uuid,
      "uuid",
    );
    // if not found in class, get from relationclassInstance
    if (!attributeInstances) {
      attributeInstances = await this.instanceUtility.getAttributeInstanceFromRelationClassInstance(
        attrUUID,
        current_class_instance?.uuid,
        "uuid",
      );
    }
    // if not found in relationclass, get from portInstance
    if (!attributeInstances && this.globalObjectInstance.current_port_instance) {
      attributeInstances = await this.instanceUtility.getAttributeInstanceFromPortInstance(
        attrUUID,
        this.globalObjectInstance.current_port_instance.uuid,
        "uuid",
      );
    }
    return attributeInstances?.value;
  }

  /**
   * Calls the value of the attribute instance in the local client based on the name of the meta attribute.
   * The context is the current class instance.
   *
   * @param {string} attributeName - The name of the meta attribute.
   * @returns {Promise<string>} - A promise resolving to the value of the attributInstance.
   */
  async attrvalByName(attrName: string): Promise<string | undefined> {
    let attributeInstances = await this.instanceUtility.getAttributeInstanceFromClassInstance(
      attrName,
      this.globalObjectInstance.current_class_instance?.uuid,
      "name",
    );
    // if not found in class, get from relationclassInstance
    if (!attributeInstances) {
      attributeInstances = await this.instanceUtility.getAttributeInstanceFromRelationClassInstance(
        attrName,
        this.globalObjectInstance.current_class_instance?.uuid,
        "name",
      );
    }
    // if not found in relationclass, get from portInstance
    if (!attributeInstances && this.globalObjectInstance.current_port_instance) {
      attributeInstances = await this.instanceUtility.getAttributeInstanceFromPortInstance(
        attrName,
        this.globalObjectInstance.current_port_instance.uuid,
        "name",
      );
    }
    return attributeInstances?.value;
  }

  /**
   * Calls the value of the attribute instance in the local client based on the UUID of any type of instance and the meta attribute UUID.
   *
   * @param {string} instUUID - The UUID of any type of instance.
   * @param {string} attrUUID - The UUID of the meta attribute.
   * @returns {Promise<string>} - A promise resolving to the value of the attributInstance.
   */
  async attrvalByInst(attrUUID: string, instUUID: string): Promise<string | undefined> {
    const instance = await this.instanceUtility.getAnyInstance(instUUID);
    if (!instance) return undefined;
    const attributeInstances = await this.instanceUtility.getAttributeInstanceFromAnyInstance(
      attrUUID,
      instance.uuid,
      "uuid",
    );
    return attributeInstances?.value;
  }

  /**
   * Retrieves the attribute instance in the local client based on the UUID of any type of instance and the meta attribute UUID.
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string} metaAttributeUUID - The UUID of the meta attribute.
   * @returns {Promise<AttributeInstance>} - A promise resolving to the attribute instance.
   */
  async getAttrByInstanceUUID(
    instanceUUID: string,
    metaAttributeUUID: string,
  ): Promise<AttributeInstance | undefined> {
    return this.findAttributeInstance(instanceUUID, metaAttributeUUID);
  }

  /**
   * Writes an attribute value of a class, relation, port or scene instance, by the uuid
   * of its meta attribute, the way an edit in the attribute window does: stored as text,
   * shown in an open attribute window, sent to collaborators and saved by the auto-save.
   * Answers whether the value changed.
   *
   * A value equal to the stored one changes nothing and sends nothing, so stored code may
   * write on every run. Unlike an edit in the window: no redraw, no undo step of its own
   * and no hybrid algorithm. When a vizRep shows the value, ask for a redraw with
   * `checkForVisualizationUpdateByAttributeUUID` once the writes are done. Collaborators
   * redraw by themselves when the change reaches them.
   *
   * Only the open scene is shared and saved. The value changes in this client only when
   * the instance belongs to another scene, or when the user may only read this shared
   * scene, as also while it is offline: it could be neither saved nor relayed. A port's
   * value is saved but not relayed, since the shared document carries no ports:
   * collaborators see it when they next load the scene, as after an edit in the window.
   *
   * @param {string} instanceUUID - The UUID of a class, relation, port or scene instance.
   * @param {string} metaAttributeUUID - The UUID of the meta attribute.
   * @param {any} value - The new value. Anything but a string is stored as its text.
   */
  async setAttrvalByInstanceUUID(instanceUUID: string, metaAttributeUUID: string, value: any): Promise<boolean> {
    const owner = await this.instanceUtility.getAnyInstance(instanceUUID);
    const attributeInstance = owner
      ? await this.instanceUtility.getAttributeInstanceFromAnyInstance(metaAttributeUUID, owner.uuid, "uuid")
      : undefined;
    // Nothing to write to. Mechanisms run from the render loop, about once a second,
    // against whatever the scene holds AT THAT MOMENT — and a delete is a chain of awaited
    // HTTP calls, so frames are drawn while the cascade is still running and an instance a
    // mechanism names can vanish between two of them. That is a normal race, not a
    // fault, so it is skipped rather than thrown: the exception escaped as an unhandled
    // rejection out of Animator.animate and took the rest of the frame with it.
    if (!owner || !attributeInstance) return false;

    // Text, as `applyFieldChange` stores it; `?? ""` because the value column is nullable.
    const text = (value ?? "").toString();
    if (attributeInstance.value === text) return false;
    attributeInstance.value = text;

    // The attribute window re-reads an instance changed in place only on a bump.
    useSelectionStore.getState().bump();
    await this.shareAttributeValue(owner, attributeInstance);
    return true;
  }

  /**
   * What a changed attribute value owes beyond this client, as `applyFieldChange` does it
   * for an edit in the attribute window: the change for collaborators and the flag for
   * the auto-save. Only for the open scene, whose session and save these are, and only
   * while the user may edit it.
   */
  private async shareAttributeValue(owner: ObjectInstance, attributeInstance: AttributeInstance): Promise<void> {
    if (this.globalObjectInstance.currentTabAccess === "read") return;
    const sceneInstance = this.globalObjectInstance.tabContext[this.globalObjectInstance.selectedTab]?.sceneInstance;
    if (!sceneInstance) return;

    const attributeUuid = attributeInstance.uuid;
    const value = attributeInstance.value;
    let change: LocalChangeType | undefined;
    // A relation instance is a ClassInstance too, so it is told apart first.
    if (owner instanceof RelationclassInstance) {
      if (!sceneInstance.relationclasses_instances.some((candidate) => candidate.uuid === owner.uuid)) return;
      change = { type: "relation_attribute_value", relationClassInstanceUuid: owner.uuid, attributeUuid, value };
    } else if (owner instanceof ClassInstance) {
      if (!sceneInstance.class_instances.some((candidate) => candidate.uuid === owner.uuid)) return;
      change = { type: "attribute_value", classInstanceUuid: owner.uuid, attributeUuid, value };
    } else if (owner instanceof SceneInstance) {
      if (owner.uuid !== sceneInstance.uuid) return;
      change = { type: "scene_attribute_value", attributeUuid, value };
    } else if (owner instanceof PortInstance) {
      if (!(await this.instanceUtility.getAllPortInstancesOfTabContext()).some((port) => port.uuid === owner.uuid)) return;
    } else {
      return;
    }

    // Written while a peer's change is replayed: theirs to save, and sending it would echo it.
    if (this.globalObjectInstance.sharedDocServiceRef?.forTab(this.globalObjectInstance.selectedTab)?.applyingRemote) return;
    if (change) publishLocalChange(change);
    markActiveSceneDirty();
  }

  /**
   * Moves a class or port instance to a position, in the same coordinates as its
   * `coordinates_2d` (a port's are relative to its class). The render loop then stores
   * the position, re-routes the relation lines, tells collaborators and marks the scene
   * for saving, as after a drag.
   *
   * No checks on purpose: when to move an object is the caller's decision, made with
   * `getTransformState`. Moved while someone drags it, the object flickers, because the
   * gizmo puts it back under the pointer on the next pointer move. Not an undo step of
   * its own. Does nothing when the open scene holds no such class or port instance —
   * for a mechanism, the ordinary race with a deletion.
   *
   * @param {string} instanceUUID - The UUID of a class or port instance in the open scene.
   * @param {number} x - Numbers, or strings holding numbers (attribute values are strings).
   * @param {number} y
   * @param {number} z
   */
  async setPositionByInstanceUUID(instanceUUID: string, x: number, y: number, z: number): Promise<void> {
    const [px, py, pz] = this.numbers("setPositionByInstanceUUID", x, y, z);
    const target = await this.transformTarget(instanceUUID);
    if (!target) return;
    target.object.position.set(px, py, pz);
    this.globalObjectInstance.render = true;
  }

  /**
   * Turns a class or port instance to a rotation, given as a quaternion in the same form
   * as its `rotation` (x, y, z, w). It is normalised, and (0, 0, 0, 0) is no rotation.
   * Otherwise as `setPositionByInstanceUUID`: stored, synced and saved by the render
   * loop, no checks, no undo step of its own.
   *
   * @param {string} instanceUUID - The UUID of a class or port instance in the open scene.
   * @param {number} x - Numbers, or strings holding numbers.
   * @param {number} y
   * @param {number} z
   * @param {number} w
   */
  async setRotationByInstanceUUID(instanceUUID: string, x: number, y: number, z: number, w: number): Promise<void> {
    const [qx, qy, qz, qw] = this.numbers("setRotationByInstanceUUID", x, y, z, w);
    const target = await this.transformTarget(instanceUUID);
    if (!target) return;
    target.object.quaternion.set(qx, qy, qz, qw).normalize();
    this.globalObjectInstance.render = true;
  }

  /**
   * Turns a class or port instance to a rotation given as angles in degrees about the
   * x, y and z axes, applied in that order (three.js's default "XYZ" Euler order). For
   * turning in the drawing plane, only `z` is needed. Stored as a quaternion like every
   * rotation; otherwise as `setRotationByInstanceUUID`.
   *
   * @param {string} instanceUUID - The UUID of a class or port instance in the open scene.
   * @param {number} x - Degrees; numbers, or strings holding numbers.
   * @param {number} y
   * @param {number} z
   */
  async setRotationInDegreesByInstanceUUID(instanceUUID: string, x: number, y: number, z: number): Promise<void> {
    const [dx, dy, dz] = this.numbers("setRotationInDegreesByInstanceUUID", x, y, z);
    const target = await this.transformTarget(instanceUUID);
    if (!target) return;
    const radians = THREE.MathUtils.degToRad;
    target.object.quaternion.setFromEuler(new THREE.Euler(radians(dx), radians(dy), radians(dz), "XYZ"));
    this.globalObjectInstance.render = true;
  }

  /**
   * Resizes a class or port instance, in the same form as its `custom_variables.scale`.
   * Its labels and buttons keep their size, as after a resize with the gizmo. A factor
   * of 0 is refused: nothing drawn at that size could be seen, or sized back. Otherwise
   * as `setPositionByInstanceUUID`: stored, synced and saved by the render loop, no
   * checks, no undo step of its own.
   *
   * @param {string} instanceUUID - The UUID of a class or port instance in the open scene.
   * @param {number} x - Numbers, or strings holding numbers.
   * @param {number} y
   * @param {number} z
   */
  async setScaleByInstanceUUID(instanceUUID: string, x: number, y: number, z: number): Promise<void> {
    const [sx, sy, sz] = this.numbers("setScaleByInstanceUUID", x, y, z);
    if (sx === 0 || sy === 0 || sz === 0) {
      throw new Error(`setScaleByInstanceUUID: a scale factor of 0 cannot be shown or undone (got ${sx}, ${sy}, ${sz})`);
    }
    const target = await this.transformTarget(instanceUUID);
    if (!target) return;
    applyScale(target.object, { x: sx, y: sy, z: sz }, portUuidsOf(target.instance));
    this.globalObjectInstance.render = true;
  }

  /**
   * Whether anyone — the local user, or a collaborator in a shared scene — is moving,
   * turning or resizing an instance right now: `{ moving, rotating, scaling }`. For
   * stored code to leave the object alone meanwhile, e.g. before calling
   * `setPositionByInstanceUUID`. It describes this moment, not an event: a mechanism,
   * running about once a second, sees only a transform still going on when it runs.
   *
   * @param {string} instanceUUID - The UUID of any instance.
   */
  async getTransformState(instanceUUID: string): Promise<TransformState> {
    return transformStateOf(instanceUUID);
  }

  /**
   * Deletes a class or relation instance of the open scene the way the Delete key does,
   * with what goes with it: a class takes its relations and ports, a relation its
   * bendpoints. The deletion is saved, sent to collaborators and recorded as one undo step.
   *
   * Answers whether it deleted anything. It leaves the scene alone and answers false when:
   *   - the open scene holds no class or relation instance of that uuid: it is gone
   *     already, or it is a port, which goes only with its class;
   *   - the user may only read this shared scene, as also while it is offline: the
   *     deletion could be neither saved nor relayed.
   *
   * No other checks, as with the transform setters: WHEN to delete is the caller's
   * decision, made with `getTransformState` for instance.
   *
   * The deletion paths let go of the selection, and of a relation being drawn, only when
   * they belong to what is deleted (deletion-handler `releaseIfDeleted`).
   *
   * For mechanisms, procedures and simulations. A vizRep draws and must not call it.
   *
   * @param {string} instanceUUID - The UUID of a class or relation instance of the open scene.
   */
  async deleteInstanceByUUID(instanceUUID: string): Promise<boolean> {
    const sceneInstance = this.globalObjectInstance.tabContext[this.globalObjectInstance.selectedTab]?.sceneInstance;
    if (!sceneInstance) return false;
    const classInstance = sceneInstance.class_instances.find((candidate) => candidate.uuid === instanceUUID);
    const relationInstance = classInstance
      ? undefined
      : sceneInstance.relationclasses_instances.find((candidate) => candidate.uuid === instanceUUID);
    const instance = classInstance ?? relationInstance;
    if (!instance) return false;
    if (this.globalObjectInstance.currentTabAccess === "read") return false;

    // Imported on demand: deletion-handler imports graphic-context, which imports this module.
    const { deletionHandler } = await import("@/engine/deletion-handler");
    if (relationInstance) {
      await deletionHandler.deleteRelationclassInstance(relationInstance);
    } else {
      await deletionHandler.deleteClassInstance(instance);
    }
    // One step for the whole cascade, recorded here as onPressDelete records it for a keypress.
    this.eventAggregator.publish("historyRecord", { label: instance.name ? `delete ${instance.name}` : "delete" });
    this.globalObjectInstance.render = true;
    return true;
  }

  /**
   * The drawn object of a class or port instance of the open scene, with the instance.
   * Undefined for anything else (a relation's line is routed, not placed) and when the
   * instance is gone.
   */
  private async transformTarget(instanceUUID: string): Promise<{ object: THREE.Object3D; instance: ObjectInstance } | undefined> {
    const sceneInstance = this.globalObjectInstance.tabContext[this.globalObjectInstance.selectedTab]?.sceneInstance;
    if (!sceneInstance) return undefined;
    const instance: ObjectInstance | undefined =
      sceneInstance.class_instances.find((candidate) => candidate.uuid === instanceUUID) ??
      (await this.instanceUtility.getAllPortInstancesOfTabContext()).find((port) => port.uuid === instanceUUID);
    if (!instance) return undefined;
    const object = this.globalObjectInstance.scene?.getObjectByProperty("uuid", instanceUUID);
    return object ? { object, instance } : undefined;
  }

  /**
   * The arguments as numbers, or an error naming the call. Strings holding numbers are
   * accepted, because attribute values — what stored code mostly computes from — are
   * strings.
   */
  private numbers(method: string, ...values: unknown[]): number[] {
    const numbers = values.map((value) => {
      if (typeof value === "number") return value;
      if (typeof value === "string" && value.trim() !== "") return Number(value);
      return NaN;
    });
    if (!numbers.every(Number.isFinite)) {
      throw new Error(`${method}: expected ${values.length} numbers, got ${JSON.stringify(values)}`);
    }
    return numbers;
  }

  /**
   * Retrieves all class (and relation class) instances in the local client based on the UUID of the meta class.
   *
   * @param {string} metaClassUUID - The UUID of the meta class.
   * @returns {Promise<ClassInstance[]>} - A promise resolving to an array of the class (and relation class) instances.
   */
  async getClassInstancesByMetaUUID(metaClassUUID: string): Promise<ClassInstance[]> {
    const instances = await this.instanceUtility.getAllClassInstancesFromOpenSceneInstance();
    return instances.filter(
      (inst) =>
        (inst instanceof ClassInstance && inst.uuid_class === metaClassUUID) ||
        (inst instanceof RelationclassInstance && inst.uuid_relationclass === metaClassUUID),
    );
  }

  /**
   * Retrieves the source (origin) class instance in the local client based on the UUID of the relation class instance.
   *
   * @param {string} relInstanceUUID - The UUID of the relation class instance.
   * @returns {Promise<ClassInstance>} - A promise resolving to the source class instance.
   */
  async getSourceByRelInstanceUUID(relInstanceUUID: string): Promise<ClassInstance | undefined> {
    const relInstance = await this.instanceUtility.getAnyInstance(relInstanceUUID);
    if (relInstance instanceof RelationclassInstance) {
      const classUUID = relInstance.role_instance_from.uuid_has_reference_class_instance;
      const classInstance = await this.instanceUtility.getAnyInstance(classUUID);
      if (classInstance instanceof ClassInstance) {
        return classInstance;
      }
    }
  }

  /**
   * Retrieves the destination (target) class instance in the local client based on the UUID of the relation class instance.
   *
   * @param {string} relInstanceUUID - The UUID of the relation class instance.
   * @returns {Promise<ClassInstance>} - A promise resolving to the destination class instance.
   */
  async getDestinationByRelInstanceUUID(
    relInstanceUUID: string,
  ): Promise<ClassInstance | null | undefined> {
    const relInstance = await this.instanceUtility.getAnyInstance(relInstanceUUID);
    if (relInstance && relInstance instanceof RelationclassInstance) {
      const role_instance_to = relInstance.role_instance_to;
      if (role_instance_to) {
        const classUUID = relInstance.role_instance_to.uuid_has_reference_class_instance;
        const classInstance = await this.instanceUtility.getAnyInstance(classUUID);
        if (classInstance instanceof ClassInstance) {
          return classInstance;
        } else {
          return null;
        }
      }
    }
  }

  /**
   * Retrieves all relation class instances in the local client where the given instance is the destination (target) based on its UUID and optionally filters them by a specific relation type (metaClassUUID).
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string|null} [metaClassUUID=null] - Optional UUID of the relation class type to filter by.
   * @returns {Promise<RelationclassInstance[]>} - A promise resolving to an array of incoming relation class instances.
   */
  async getIncomingRelationsByInstanceUUID(
    instanceUUID: string,
    metaClassUUID: string | null = null,
  ): Promise<RelationclassInstance[]> {
    return this.instanceUtility.getIncomingRelationsFromInstance(instanceUUID, metaClassUUID);
  }

  /**
   * Retrieves all relation class instances in the local client where the given instance is the source (origin) based on its UUID and optionally filters them by a specific relation type (metaClassUUID).
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string|null} [metaClassUUID=null] - Optional UUID of the relation class type to filter by.
   * @returns {Promise<RelationclassInstance[]>} - A promise resolving to an array of outgoing relation class instances.
   */
  async getOutgoingRelationsByInstanceUUID(
    instanceUUID: string,
    metaClassUUID: string | null = null,
  ): Promise<RelationclassInstance[]> {
    return this.instanceUtility.getOutgoingRelationsFromInstance(instanceUUID, metaClassUUID);
  }

  /**
   * Checks if any type of instance in the local client has both incoming and outgoing relations (i.e. is connected).
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @returns {Promise<boolean>} - A promise resolving to "true" if the instance is connected, or "false" otherwise.
   */
  async isConnected(instanceUUID: string): Promise<boolean> {
    const incomingRelations = await this.instanceUtility.getIncomingRelationsFromInstance(instanceUUID);
    const outgoingRelations = await this.instanceUtility.getOutgoingRelationsFromInstance(instanceUUID);
    return incomingRelations.length > 0 && outgoingRelations.length > 0;
  }

  /**
   * The instance whose vizRep is running: the class, relation or port instance being
   * drawn. Undefined outside a vizRep — a mechanism or a simulation is handed its
   * instance as its second argument instead.
   *
   * Answered by the stand-in a tracked vizRep run reads through (see vizrep-reads); this
   * is what any other caller gets.
   */
  async self(): Promise<ObjectInstance | undefined> {
    return undefined;
  }

  /**
   * The value of an attribute of any instance, by the name of its meta attribute — what
   * `attrvalByName` is for the instance being drawn.
   *
   * @param {string} attrName - The name of the meta attribute.
   * @param {string} instUUID - The UUID of any type of instance.
   */
  async attrvalByNameAndInst(attrName: string, instUUID: string): Promise<string | undefined> {
    const attributeInstance = await this.instanceUtility.getAttributeInstanceFromAnyInstance(attrName, instUUID, "name");
    return attributeInstance?.value;
  }

  /**
   * The instances at the far ends of the relations that END at the given instance, in the
   * order of the relations: its sources. Each is listed once, and may be a class,
   * relation or port instance. Optionally only relations of the given relation classes.
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string|string[]|null} [relationClassUUIDs] - The relation class(es) to follow.
   */
  async getSourcesByInstanceUUID(instanceUUID: string, relationClassUUIDs: string | string[] | null = null): Promise<ObjectInstance[]> {
    return this.relatedInstances(instanceUUID, relationClassUUIDs, "to");
  }

  /**
   * The instances at the far ends of the relations that START at the given instance, in
   * the order of the relations: its destinations. Each is listed once, and may be a class,
   * relation or port instance. Optionally only relations of the given relation classes.
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string|string[]|null} [relationClassUUIDs] - The relation class(es) to follow.
   */
  async getDestinationsByInstanceUUID(instanceUUID: string, relationClassUUIDs: string | string[] | null = null): Promise<ObjectInstance[]> {
    return this.relatedInstances(instanceUUID, relationClassUUIDs, "from");
  }

  /**
   * @param end Which end of a relation `instanceUUID` is on: "from" collects the
   * instances at the "to" ends, and the other way round.
   */
  private async relatedInstances(instanceUUID: UUID, relationClassUUIDs: string | string[] | null, end: "from" | "to"): Promise<ObjectInstance[]> {
    const relationClasses = relationClassUUIDs == null ? null : new Set(([] as string[]).concat(relationClassUUIDs));
    const related: ObjectInstance[] = [];
    const seen = new Set<UUID>();
    for (const relation of await this.instanceUtility.getAllRelationClassInstances()) {
      if (relationClasses && !relationClasses.has(relation.uuid_relationclass)) continue;
      const [near, far] = end === "from" ? [relation.role_instance_from, relation.role_instance_to] : [relation.role_instance_to, relation.role_instance_from];
      if (referenceTarget(near) !== instanceUUID) continue;
      const farUUID = referenceTarget(far);
      if (!farUUID || seen.has(farUUID)) continue;
      const instance = await this.instanceUtility.getAnyInstance(farUUID);
      if (!instance) continue;
      seen.add(farUUID);
      related.push(instance as ObjectInstance);
    }
    return related;
  }

  /**
   * The rows of a table attribute of any instance, top to bottom. A row maps each of its
   * cells under the name of the cell's meta attribute (the column) and under that meta
   * attribute's UUID, so `row.Product.value` and `row["<uuid>"].value` read the same
   * cell; a column the row has no cell for is missing. A cell holding a reference is
   * resolved with `getReference`. Empty when the instance has no such attribute.
   *
   * @param {string} instanceUUID - The UUID of any type of instance.
   * @param {string} tableAttrUUID - The UUID of the table's meta attribute.
   */
  async getTableRows(instanceUUID: string, tableAttrUUID: string): Promise<Record<string, AttributeInstance>[]> {
    const table = await this.findAttributeInstance(instanceUUID, tableAttrUUID);
    const rows: Record<string, AttributeInstance>[] = [];
    for (const cell of table?.table_attributes ?? []) {
      if (!Number.isInteger(cell.table_row) || cell.table_row < 0) continue;
      while (rows.length <= cell.table_row) rows.push({});
      if (cell.name) rows[cell.table_row][cell.name] = cell;
      rows[cell.table_row][cell.uuid_attribute] = cell;
    }
    return rows;
  }

  /**
   * The instance a reference attribute — or a cell of a reference column — points at:
   * a class, relation, port, scene or attribute instance. Undefined when it holds no
   * reference, or when the instance is not in the local client; a reference into a scene
   * not loaded yet resolves after `loadAllSceneInstances`. The attribute's own value
   * keeps the target's name as it was when the reference was set.
   *
   * @param {AttributeInstance} attributeInstance - The reference attribute or cell.
   */
  async getReference(attributeInstance: AttributeInstance): Promise<ObjectInstance | undefined> {
    const target = referenceTarget(attributeInstance?.role_instance_from);
    if (!target) return undefined;
    return ((await this.instanceUtility.getAnyInstance(target)) ?? undefined) as ObjectInstance | undefined;
  }

  /**
   * Wait for any vizRep update in flight to finish, then claim the flag for the update
   * we are about to request, so requests do not pile onto a half-updated instance.
   *
   * BOUNDED, because one wait can never be satisfied: this is part of the `gc.expression.*`
   * surface that stored code strings call, and a vizRep asking for a redraw from INSIDE
   * the update that is running it waits for a flag only that same update's `finally` can
   * clear. That used to hang the one call chain; now that vizRep updates hold the draw
   * lane, an unbounded wait would hold the lane with it and freeze clicks, remote changes
   * and undo along with it. After the deadline the request goes ahead and says so —
   * a redraw racing a stale flag is recoverable, a frozen canvas is not.
   */
  private async claimVizRepUpdate(): Promise<void> {
    const deadline = Date.now() + CLAIM_VIZREP_TIMEOUT_MS;
    while (!this.globalObjectInstance.readyForVizRepUpdate) {
      if (Date.now() >= deadline) {
        logger.log(
          `vizRep update still in flight after ${CLAIM_VIZREP_TIMEOUT_MS}ms; requesting anyway`,
          "close",
        );
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    this.globalObjectInstance.readyForVizRepUpdate = false;
  }

  /** Ask the vizRep pipeline to re-evaluate the whole open scene. */
  async checkForVisualizationUpdate() {
    await this.claimVizRepUpdate();
    this.eventAggregator.publish("checkForVizRepUpdate");
  }

  /** Ask the vizRep pipeline to re-evaluate just the instance holding one attribute. */
  async checkForVisualizationUpdateByAttributeUUID(instanceUUID: string, metaAttributeUUID: string) {
    const attributeInstance = await this.findAttributeInstance(instanceUUID, metaAttributeUUID);
    if (!attributeInstance) return;

    await this.claimVizRepUpdate();
    this.eventAggregator.publish("checkForVizRepUpdateByAttributeInstance", attributeInstance);
  }

  /**
   * The attribute instance of `metaAttributeUUID` on any kind of instance, or undefined
   * when the scene no longer holds that instance — which is the ordinary outcome for a
   * mechanism naming something the user has just deleted.
   */
  private async findAttributeInstance(instanceUUID: string, metaAttributeUUID: string): Promise<AttributeInstance | undefined> {
    const instance = await this.instanceUtility.getAnyInstance(instanceUUID);
    if (!instance) return undefined;
    return this.instanceUtility.getAttributeInstanceFromAnyInstance(metaAttributeUUID, instance.uuid, "uuid");
  }

  /**
   * A line in the log window, and nothing else: `notify` is the snackbar. `status` is the
   * Material icon name the window shows beside the line: "info", "done", "close",
   * "error", "warning", …
   */
  log(message: string, status: string = "info"): void {
    logger.log(message, status);
  }

  /**
   * The snackbar, and nothing else: `log` is the log window. It shows `message` as text
   * for a few seconds. There is one snackbar, shared with the app's own messages, so a
   * new message replaces the one showing. `severity` is "error", "warning", "info" or
   * "success"; anything else shows as "info".
   */
  notify(message: string, severity: string = "info"): void {
    logger.notify(String(message), isSnackbarSeverity(severity) ? severity : "info");
  }

  /**
   * Fetches every scene into the local tree, which the tree otherwise fills per expanded
   * SceneType. The other walkers here only see what is local, so a procedure following a
   * reference into another scene needs this first.
   *
   * Imported on demand because scene-tree-service imports the `@/engine` barrel, and the
   * barrel imports this module through graphic-context.
   */
  async loadAllSceneInstances(): Promise<void> {
    const { loadAllSceneInstances } = await import("./scene-tree-service");
    await loadAllSceneInstances();
  }

  /**
   * The instance with this uuid, in any local scene. `getSourceByRelInstanceUUID` and
   * friends can only reach an instance through a relation, so without this a procedure
   * could not tell the class of a referenced instance that has none.
   */
  async getInstanceByUUID(instanceUUID: string) {
    return this.instanceUtility.getAnyInstance(instanceUUID);
  }

  /** A cached file as a data-URL, for image and icon vizReps. */
  async getImageByUUID(fileUUID: UUID): Promise<string> {
    return this.fileUtility.FiletoDataUrl(this.metaUtility.getFileByUUID(fileUUID));
  }

  /** A cached file as raw bytes, for the glTF and URDF loaders. */
  async getGltfByUUID(fileUUID: UUID): Promise<ArrayBuffer> {
    return this.metaUtility.getFileByUUID(fileUUID).arrayBuffer();
  }
}

// Module singleton — one shared instance.
export const expressionUtility = new ExpressionUtility();

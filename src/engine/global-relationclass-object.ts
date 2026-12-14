import { RelationclassInstance, UUID } from "@gds";
import { globalObject } from "@/engine/global-definition";
import { logger } from "@/resources/services/logger";

/**
 * The palette's relation classes for the open scene type, and which of them is armed
 * for drawing — the relation counterpart of `globalClassObject`.
 *
 * `relationclassInstanceInCreation` holds the relation being drawn between the first
 * click and the closing one, so a right-click can delete a half-finished relation.
 */
export class GlobalRelationclassObject {
  relationClassUUID: UUID[];
  relationClassNames: string[];
  relationClassGeometry: string[];
  /** The armed relation class's name, for messages; the uuid below is what identifies it. */
  selectedRelationClass: string;
  relationclassInstanceInCreation!: RelationclassInstance;

  /**
   * The armed relation class. Kept by uuid, not looked up by name: two scene types can
   * each have a relation class of the same name (BPMN's "Sequence Flow" and another's).
   */
  private selectedRelationClassUUID: UUID;

  private globalObjectInstance = globalObject;
  private logger = logger;

  constructor() {
    this.relationClassNames = [];
    this.relationClassGeometry = [];
    this.selectedRelationClass = "";
    this.selectedRelationClassUUID = "";
    this.relationClassUUID = [];
  }

  /**
   * Point the palette at the open tab's scene type. Called on every scene open and tab
   * switch, so its relation classes replace whatever the lists held before instead of
   * piling up behind another scene type's. A relation class armed in another scene type,
   * which this one does not have, is disarmed.
   */
  initRelationClasses() {
    const tabContext = this.globalObjectInstance.tabContext[this.globalObjectInstance.selectedTab];
    const tabContextClasses = tabContext["sceneType"].relationclasses;
    // Emptied in place: whoever holds the lists keeps the same arrays.
    this.relationClassNames.length = 0;
    this.relationClassGeometry.length = 0;
    this.relationClassUUID.length = 0;
    for (const element of tabContextClasses) {
      this.relationClassNames.push(element.name);
      this.relationClassGeometry.push(JSON.stringify(element.geometry));
      this.relationClassUUID.push(element.uuid);
    }
    if (this.selectedRelationClassUUID && !this.relationClassUUID.includes(this.selectedRelationClassUUID)) {
      this.selectedRelationClass = "";
      this.selectedRelationClassUUID = "";
    }
  }

  onObjectChange() {
    // push to log file
    this.logger.log(`The selected relationClass object has changed to ${this.getSelectedRelationClass()}`, "info");
  }

  getSelectedRelationClass() {
    return this.selectedRelationClass;
  }

  setSelectedRelationClassByUUID(theUUID: string) {
    const index = this.relationClassUUID.findIndex((uuid) => uuid === theUUID);
    this.selectedRelationClass = this.relationClassNames[index];
    this.selectedRelationClassUUID = this.relationClassUUID[index];
    this.onObjectChange();
  }

  /** The armed relation class's uuid. */
  getSelectedRelationClassUUID() {
    return this.selectedRelationClassUUID;
  }
}

// Module singleton — one shared instance.
export const globalRelationclassObject = new GlobalRelationclassObject();

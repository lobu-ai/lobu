import {
  defineDeviceConnector,
  serializeDeviceConnector,
  type DeviceConnectorDefinition,
  type DeviceConnectorManifest,
} from "@lobu/connector-sdk";
import { macDeviceConnectorSpecs } from "./mac-definitions.js";
import { osShellDeviceConnector } from "./os-shell.js";
import { sqliteFileDeviceConnector } from "./sqlite-file.js";

export const macDeviceConnectorDefinitions = defineDeviceConnector(
  [
    ...macDeviceConnectorSpecs,
    osShellDeviceConnector,
    sqliteFileDeviceConnector,
  ].sort((left, right) => left.key.localeCompare(right.key))
) as readonly DeviceConnectorDefinition[];

export const macDeviceConnectorRegistry = Object.freeze(
  Object.fromEntries(
    macDeviceConnectorDefinitions.map((definition) => [
      definition.key,
      definition,
    ])
  )
) as Readonly<Record<string, DeviceConnectorDefinition>>;

export const macDeviceConnectorManifests: readonly DeviceConnectorManifest[] =
  macDeviceConnectorDefinitions.map(serializeDeviceConnector);

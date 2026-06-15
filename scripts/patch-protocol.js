#!/usr/bin/env node
// Patches the minecraft-data 26.1.2 protocol.json to fix known issues:
// 1. packet_common_* types defined at top-level but not visible in play.toClient.types
// 2. game_rule_values and low_disk_space_warning missing from the params switch
// 3. optional_living_entity_reference referenced in entityMetadataEntry but never defined

import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const mdPath = dirname(require.resolve('minecraft-data'));
const protoPath = join(mdPath, 'minecraft-data/data/pc/26.1.2/protocol.json');

let proto;
try {
  proto = JSON.parse(readFileSync(protoPath, 'utf8'));
} catch {
  console.log('[patch-protocol] 26.1.2 protocol.json not found, skipping patch.');
  process.exit(0);
}

const playTypes = proto.play.toClient.types;
const topTypes = proto.types || {};

// Fix 1: copy packet_common_* from top-level types into play.toClient.types
let copied = 0;
for (const [name, def] of Object.entries(topTypes)) {
  if (name.startsWith('packet_common_') && !playTypes[name]) {
    playTypes[name] = def;
    copied++;
  }
}

// Fix 2: add game_rule_values and low_disk_space_warning to the params switch
const packetFields = playTypes['packet'][1];
const paramsField = packetFields.find(f => f.name === 'params');
const switchFields = paramsField.type[1].fields;

let added = 0;
if (!switchFields['game_rule_values']) {
  playTypes['packet_game_rule_values'] = ['container', []];
  switchFields['game_rule_values'] = 'packet_game_rule_values';
  added++;
}
if (!switchFields['low_disk_space_warning']) {
  playTypes['packet_low_disk_space_warning'] = ['container', []];
  switchFields['low_disk_space_warning'] = 'packet_low_disk_space_warning';
  added++;
}

// Fix 3: define optional_living_entity_reference (replaced optional_uuid in entity metadata type 13)
// It's an optional varint (entity ID), following Minecraft's shift from UUIDs to entity IDs
const allTypes = { ...topTypes, ...playTypes };
let definedTypes = 0;
if (!allTypes['optional_living_entity_reference']) {
  playTypes['optional_living_entity_reference'] = ['option', 'varint'];
  definedTypes++;
}

// Fix 4: Packets containing Slot/item data fail to parse in 26.1.2 because SlotComponent.entity_data
// contains NBT in a format prismarine-nbt 2.8.0 can't decode. Stub all affected packets to skip
// slot data as restBuffer. TODO: update prismarine-nbt for full 26.1.2 NBT support.

// window_items (0x12): sent when a container/inventory is opened
playTypes['packet_window_items'] = ['container', [
  { name: 'windowId', type: 'ContainerID' },
  { name: 'stateId', type: 'varint' },
  { name: 'items', type: 'restBuffer' },
]];

// set_slot (0x14): sent when a single inventory slot changes
playTypes['packet_set_slot'] = ['container', [
  { name: 'windowId', type: 'ContainerID' },
  { name: 'stateId', type: 'varint' },
  { name: 'slot', type: 'i16' },
  { name: 'item', type: 'restBuffer' },
]];

// entity_equipment (0x66): sent when an entity's held item or armor changes
playTypes['packet_entity_equipment'] = ['container', [
  { name: 'entityId', type: 'varint' },
  { name: 'equipments', type: 'restBuffer' },
]];

writeFileSync(protoPath, JSON.stringify(proto, null, 2));
console.log(`[patch-protocol] Patched 26.1.2 protocol.json: copied ${copied} packet_common types, added ${added} missing switch entries, defined ${definedTypes} missing types, stubbed slot packets.`);

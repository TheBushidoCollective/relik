/** Small 3MF packages, built in memory the way slicers write them. */
import { deflateRawSync } from 'node:zlib';
import {
  writeZipCentralRecord,
  writeZipEnd,
  writeZipLocalHeader,
  type ZipEntryRecord,
} from '@relic/format';
import { crc32 } from '@relic/format/zip-index';

export interface PartOptions {
  /** A directory entry that understates what the data inflates to. */
  readonly declaredSize?: number;
}

export function zipParts(
  parts: Readonly<Record<string, string>>,
  options: Readonly<Record<string, PartOptions>> = {}
): Uint8Array {
  const encoder = new TextEncoder();
  const packed = Object.entries(parts).map(([name, text]) => {
    const bytes = encoder.encode(text);
    return {
      name: encoder.encode(name),
      bytes,
      data: new Uint8Array(deflateRawSync(bytes)),
      size: options[name]?.declaredSize ?? bytes.length,
    };
  });
  const records: ZipEntryRecord[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const part of packed) {
    records.push({
      nameBytes: part.name,
      method: 8,
      crc32: crc32(part.bytes),
      compressedSize: part.data.length,
      uncompressedSize: part.size,
      localHeaderOffset: offset,
    });
    offset += 30 + part.name.length + part.data.length;
    directorySize += 46 + part.name.length;
  }
  const out = new Uint8Array(offset + directorySize + 22);
  let at = 0;
  packed.forEach((part, index) => {
    at += writeZipLocalHeader(out, at, records[index]!);
    out.set(part.data, at);
    at += part.data.length;
  });
  const directoryOffset = at;
  for (const record of records) at += writeZipCentralRecord(out, at, record);
  writeZipEnd(out, at, {
    entryCount: records.length,
    directorySize,
    directoryOffset,
    comment: new Uint8Array(),
  });
  return out;
}

export const CORE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
export const MATERIAL =
  'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
export const PRODUCTION =
  'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';

export function modelXml(
  resources: string,
  build = '',
  attributes = 'unit="millimeter"'
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<model ${attributes} xmlns="${CORE}" xmlns:m="${MATERIAL}" xmlns:p="${PRODUCTION}">
 <metadata name="Title">a &lt;fixture&gt;</metadata>
 <resources>${resources}</resources>
 <build>${build}</build>
</model>`;
}

export const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>`;

export const RELATIONSHIPS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>`;

export function threeMf(
  model: string,
  extra: Readonly<Record<string, string>> = {},
  options: Readonly<Record<string, PartOptions>> = {}
): Uint8Array {
  return zipParts(
    {
      '[Content_Types].xml': CONTENT_TYPES,
      '_rels/.rels': RELATIONSHIPS,
      '3D/3dmodel.model': model,
      ...extra,
    },
    options
  );
}

/** A tetrahedron `size` units across, at the origin. */
export function tetrahedron(size = 10, triangleAttributes = ''): string {
  return `<mesh><vertices>
<vertex x="0" y="0" z="0"/><vertex x="${size}" y="0" z="0"/>
<vertex x="0" y="${size}" z="0"/><vertex x="0" y="0" z="${size}"/>
</vertices><triangles>
<triangle v1="0" v2="2" v3="1"${triangleAttributes}/><triangle v1="0" v2="1" v3="3"/>
<triangle v1="1" v2="2" v3="3"/><triangle v1="0" v2="3" v3="2"/>
</triangles></mesh>`;
}

/** An axis-aligned box as twelve triangles. */
export function box(x: number, y: number, z: number): string {
  const vertices = [0, 1, 2, 3, 4, 5, 6, 7]
    .map(
      (i) =>
        `<vertex x="${i & 1 ? x : 0}" y="${i & 2 ? y : 0}" z="${i & 4 ? z : 0}"/>`
    )
    .join('');
  const faces = [
    [0, 2, 1],
    [1, 2, 3],
    [4, 5, 6],
    [5, 7, 6],
    [0, 1, 4],
    [1, 5, 4],
    [2, 6, 3],
    [3, 6, 7],
    [0, 4, 2],
    [2, 4, 6],
    [1, 3, 5],
    [3, 7, 5],
  ];
  return `<mesh><vertices>${vertices}</vertices><triangles>${faces
    .map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
    .join('')}</triangles></mesh>`;
}

/**
 * A Bambu Studio style project: the production extension, one mesh part per
 * object, filament assignments and a negative volume.
 */
export function bambuProject(): Uint8Array {
  const object = (id: number, mesh: string) =>
    `<object id="${id}" type="model">${mesh}</object>`;
  const component = (path: string, id: number, transform: string) =>
    `<component p:path="/3D/Objects/${path}" objectid="${id}" transform="${transform}"/>`;
  const at = (x: number, y: number, z = 0) =>
    `1 0 0 0 1 0 0 0 1 ${x} ${y} ${z}`;
  const root = modelXml(
    `<object id="10" type="model"><components>
      ${component('object_1.model', 1, at(0, 0))}
      ${component('object_1.model', 2, at(5, 5, 10))}
      ${component('object_1.model', 3, at(0, 0, 0))}
    </components></object>
    <object id="11" type="model"><components>
      ${component('object_2.model', 4, at(0, 0))}
    </components></object>`,
    `<item objectid="10" transform="${at(0, 0)}" printable="1"/>
     <item objectid="11" transform="${at(55, 0)}" printable="1"/>
     <item objectid="11" transform="0 1 0 -1 0 0 0 0 1 100 0 0"/>`,
    'unit="millimeter" requiredextensions="p"'
  );
  const part = (id: number, subtype: string, extruder?: number) =>
    `<part id="${id}" subtype="${subtype}">${
      extruder ? `<metadata key="extruder" value="${extruder}"/>` : ''
    }</part>`;
  return threeMf(root, {
    '3D/Objects/object_1.model': modelXml(
      object(1, box(40, 40, 10)) +
        object(2, box(30, 30, 12)) +
        object(3, box(80, 4, 80))
    ),
    '3D/Objects/object_2.model': modelXml(object(4, tetrahedron(30))),
    'Metadata/model_settings.config': `<?xml version="1.0" encoding="UTF-8"?>
<config>
 <object id="10"><metadata key="extruder" value="1"/>
  ${part(1, 'normal_part')}${part(2, 'normal_part', 2)}${part(3, 'negative_part')}
 </object>
 <object id="11"><metadata key="extruder" value="3"/>${part(4, 'normal_part')}</object>
</config>`,
    'Metadata/project_settings.config': JSON.stringify({
      filament_colour: ['#2850E0', '#F72323', '#FFC800'],
    }),
  });
}

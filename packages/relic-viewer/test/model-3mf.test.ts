import { describe, expect, test } from 'bun:test';
import {
  deriveRendererClass,
  guessMimetype,
  modelFormatFromMime,
  sniffContentClass,
  sniffModelFormat,
  planStoredZip,
} from '@relic/format';
import { crc32 } from '@relic/format/zip-index';
import { contentFromBlob } from '../src/content.ts';
import {
  MODEL_3MF_LIMITS,
  parse3mf,
  type Model3mfLimits,
} from '../src/model-3mf.ts';
import type { ModelErrorCode, ParsedModel } from '../src/model-parse.ts';
import { routeContent, routeFor } from '../src/viewer.ts';
import {
  bambuProject,
  box,
  CONTENT_TYPES,
  CORE,
  modelXml,
  RELATIONSHIPS,
  tetrahedron,
  threeMf,
  zipParts,
} from './three-mf-fixture.ts';

const item = (id: number, transform?: string) =>
  `<item objectid="${id}"${transform ? ` transform="${transform}"` : ''}/>`;
const object = (id: number, content: string, attributes = '') =>
  `<object id="${id}" ${attributes}>${content}</object>`;
const simple = (resources: string, build = item(1), attributes?: string) =>
  threeMf(modelXml(resources, build, attributes));
const one = simple(object(1, tetrahedron()));

async function expectRefusal(
  bytes: Uint8Array,
  code: ModelErrorCode,
  limits: Partial<Model3mfLimits> = {}
): Promise<void> {
  await expect(
    parse3mf(bytes, { ...MODEL_3MF_LIMITS, ...limits })
  ).rejects.toMatchObject({ code });
}

/** The linear color of each placed copy, as sRGB hex. */
function copyColors(model: ParsedModel): string[] {
  const hex = (linear: number) =>
    Math.round(
      (linear <= 0.0031308
        ? linear * 12.92
        : 1.055 * linear ** (1 / 2.4) - 0.055) * 255
    )
      .toString(16)
      .padStart(2, '0');
  const colors: string[] = [];
  for (let at = 12; at < model.placements!.length; at += 15)
    colors.push(
      `#${[...model.placements!.slice(at, at + 3)].map(hex).join('')}`
    );
  return colors;
}

const vertexHex = (model: ParsedModel, vertex: number) => [
  ...model.colors!.slice(vertex * 3, vertex * 3 + 3),
];

describe('3MF recognition', () => {
  test('is a model by content, name and type, and only those', async () => {
    expect(sniffModelFormat(one)).toBe('3mf');
    expect(sniffContentClass(one)).toBe('model');
    expect(deriveRendererClass(one, 'part.3mf')).toBe('model');
    expect(deriveRendererClass(one, 'part')).toBe('model');
    expect(deriveRendererClass(one, 'part.zip')).toBe('archive');
    expect(deriveRendererClass(one, 'part.stl')).toBe('archive');
    expect(guessMimetype('part.3MF', 'model')).toBe('model/3mf');
    expect(modelFormatFromMime('model/3mf; charset=binary')).toBe('3mf');
    for (const type of ['model/3mf', 'application/octet-stream'])
      expect(await routeFor('part.3mf', type, one)).toMatchObject({
        route: 'model',
        modelFormat: '3mf',
      });
    expect(
      (await routeFor('part', 'application/octet-stream', one)).route
    ).toBe('model');
  });

  test('carries the routed format when the header also reads as STL', async () => {
    const names = [
      'padding',
      '[Content_Types].xml',
      '3D/3dmodel.model',
    ] as const;
    // Past the 16 MiB a prefix holds, sized to 84 bytes plus whole records.
    const records = 340_000;
    const total = 84 + records * 50;
    const overhead = names.reduce(
      (sum, name) => sum + 76 + 2 * name.length,
      22
    );
    const padding = new Uint8Array(total - overhead);
    // Byte 80 of the file is where binary STL keeps its triangle count.
    new DataView(padding.buffer).setUint32(80 - 30 - 7, records, true);
    const data = [padding, new Uint8Array(), new Uint8Array()];
    const layout = planStoredZip(
      names.map((name, index) => ({
        name,
        size: data[index]!.length,
        crc32: crc32(data[index]!),
      }))
    );
    const blob = new Blob([
      ...names.flatMap((_, index) => [
        layout.localHeaders[index]!,
        data[index]!,
      ]),
      layout.centralDirectory,
      layout.end,
    ] as BlobPart[]);
    expect(blob.size).toBe(total);
    const content = await contentFromBlob(blob);
    expect(sniffModelFormat(content.head, content.size)).toBe('stl');
    expect(
      await routeContent('part', 'application/octet-stream', content)
    ).toMatchObject({ route: 'model', modelFormat: '3mf' });
  });

  test('leaves a zip named as one, and a lookalike, to download', async () => {
    const zip = zipParts({ 'notes.txt': 'hello' });
    expect(sniffModelFormat(zip)).toBeUndefined();
    expect(deriveRendererClass(zip, 'part.3mf')).toBe('archive');
    expect((await routeFor('part.3mf', 'model/3mf', zip)).route).toBe(
      'download'
    );
    expect(await routeFor('part.zip', 'application/zip', one)).toEqual({
      route: 'download',
      notice: undefined,
    });
    expect((await routeFor('part.png', 'image/png', one)).route).toBe(
      'download'
    );
  });
});

describe('3MF geometry', () => {
  test('converts the declared unit to millimetres', async () => {
    const model = await parse3mf(
      simple(object(1, tetrahedron(2)), item(1), 'unit="inch"')
    );
    expect(model.unit).toBe('mm');
    expect(model.bounds.max[0]).toBeCloseTo(50.8, 3);
    expect(model.positions).toHaveLength(36);
    expect(model.tinted).toBe(false);
    expect(model.colors).toBeUndefined();
  });

  test('composes build and component transforms, sharing meshes', async () => {
    const model = await parse3mf(
      simple(
        object(1, tetrahedron(10)) +
          object(
            2,
            `<components>
              <component objectid="1"/>
              <component objectid="1" transform="2 0 0 0 2 0 0 0 2 100 0 0"/>
            </components>`
          ),
        item(2, '0 1 0 -1 0 0 0 0 1 0 0 5')
      )
    );
    expect(model.draws).toEqual([{ start: 0, count: 12, copies: 2 }]);
    // Scaled and moved to x=100..120, then turned a quarter turn about Z.
    expect(model.bounds.min).toEqual([-20, 0, 5]);
    expect(model.bounds.max).toEqual([0, 120, 25]);
  });

  test('reads production-extension parts and hides negative volumes', async () => {
    const model = await parse3mf(bambuProject());
    expect(model.draws!.map((draw) => draw.copies)).toEqual([1, 1, 2]);
    expect(copyColors(model)).toEqual([
      '#2850e0',
      '#f72323',
      '#ffc800',
      '#ffc800',
    ]);
    expect(model.warnings).toEqual(['helpers-hidden']);
    expect(model.tinted).toBe(true);
    // The 80 mm negative slab is not there to stretch the bounds.
    expect(model.bounds.max[2]).toBeCloseTo(30, 3);
  });

  test('paints base materials by object and color groups by corner', async () => {
    const model = await parse3mf(
      simple(
        `<basematerials id="5">
           <base name="a" displaycolor="#FF0000"/>
           <base name="b" displaycolor="#00FF00FF"/>
         </basematerials>
         <m:colorgroup id="6">
           <m:color color="#0000FF"/><m:color color="#FFFFFF"/>
         </m:colorgroup>` +
          object(
            1,
            tetrahedron(10, ' pid="6" p1="0" p2="1" p3="0"'),
            'pid="5" pindex="1"'
          )
      )
    );
    expect(vertexHex(model, 0)).toEqual([0, 0, 65535]);
    expect(vertexHex(model, 1)).toEqual([65535, 65535, 65535]);
    expect(vertexHex(model, 3)).toEqual([0, 65535, 0]);
    expect(model.tinted).toBe(true);
  });

  test('keeps filament copies and painted faces from bleeding', async () => {
    const colors = `<basematerials id="5">
      <base name="a" displaycolor="#FF0000"/></basematerials>`;
    const project = threeMf(
      modelXml(
        colors + object(1, tetrahedron()) + object(2, tetrahedron(), 'pid="5"'),
        item(1) + item(2)
      ),
      {
        'Metadata/model_settings.config': '<config><object id="1"/></config>',
        'Metadata/project_settings.config': JSON.stringify({
          filament_colour: ['#00FF00'],
        }),
      }
    );
    const model = await parse3mf(project);
    // The first mesh takes its color from its copy, so its faces stay white.
    expect(vertexHex(model, 0)).toEqual([65535, 65535, 65535]);
    expect(vertexHex(model, 12)).toEqual([65535, 0, 0]);
    expect(copyColors(model)).toEqual(['#00ff00', '#ffffff']);

    const textureOnly = await parse3mf(
      simple(
        `<m:texture2dgroup id="5" texid="4"/>` +
          object(1, tetrahedron(), 'pid="5"')
      )
    );
    expect(textureOnly.tinted).toBe(false);
    expect(textureOnly.colors).toBeUndefined();
  });

  test('reads PrusaSlicer volumes inside one merged mesh', async () => {
    const volume = (first: number, type: string, extruder: number) =>
      `<volume firstid="${first}" lastid="${first + 11}">
        <metadata type="volume" key="volume_type" value="${type}"/>
        <metadata type="volume" key="extruder" value="${extruder}"/>
       </volume>`;
    const twice = box(10, 10, 10).replace(
      /<triangles>(.*)<\/triangles>/,
      '<triangles>$1$1</triangles>'
    );
    const model = await parse3mf(
      threeMf(modelXml(object(1, twice), item(1)), {
        'Metadata/Slic3r_PE_model.config': `<config><object id="1">
          ${volume(0, 'ModelPart', 2)}${volume(12, 'ParameterModifier', 1)}
        </object></config>`,
        'Metadata/Slic3r_PE.config':
          '; extruder_colour = "";""\n; filament_colour = #FF0000;#00FF00\n',
      })
    );
    expect(model.positions).toHaveLength(12 * 9);
    expect(vertexHex(model, 0)).toEqual([0, 65535, 0]);
    expect(model.warnings).toEqual(['helpers-hidden']);
  });

  test('says paint and textures are not drawn', async () => {
    const painted = await parse3mf(
      simple(object(1, tetrahedron(10, ' paint_color="4"')))
    );
    expect(painted.warnings).toEqual(['paint-ignored']);
    const textured = await parse3mf(
      simple(
        `<m:texture2dgroup id="5" texid="4"/>` +
          object(1, tetrahedron(), 'pid="5"')
      )
    );
    expect(textured.warnings).toEqual(['materials-ignored']);
  });

  test('ignores unreadable slicer settings rather than the model', async () => {
    const model = await parse3mf(
      threeMf(modelXml(object(1, tetrahedron()), item(1)), {
        'Metadata/model_settings.config': '<config><object id="1">',
      })
    );
    expect(model.tinted).toBe(false);
  });
});

describe('hostile 3MF', () => {
  test('refuses a DTD, so entities never expand', async () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [
      <!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">
    ]><model unit="millimeter">&b;</model>`;
    await expectRefusal(threeMf(bomb), 'invalid-data');
  });

  test('bounds what is inflated, whatever the directory claims', async () => {
    const big = modelXml(
      object(1, tetrahedron()) + `<!--${' '.repeat(100_000)}-->`,
      item(1)
    );
    await expectRefusal(threeMf(big), 'limit-exceeded', { maxXmlBytes: 9_000 });
    await expectRefusal(
      threeMf(big, {}, { '3D/3dmodel.model': { declaredSize: 100 } }),
      'invalid-data'
    );
    await expectRefusal(one, 'limit-exceeded', { maxBytes: one.length - 1 });
  });

  test('bounds triangles held and triangles placed', async () => {
    await expectRefusal(one, 'limit-exceeded', { maxTriangles: 3 });
    await expectRefusal(one, 'limit-exceeded', { maxSourceVertices: 3 });
    await expectRefusal(one, 'limit-exceeded', { maxResources: 1 });
    const thrice = simple(object(1, tetrahedron()), item(1).repeat(3));
    await expectRefusal(thrice, 'limit-exceeded', { maxDrawnTriangles: 11 });
  });

  test('bounds exponential and cyclic components', async () => {
    const levels = Array.from({ length: 12 }, (_, level) =>
      object(
        level + 2,
        `<components>${`<component objectid="${level + 1}"/>`.repeat(10)}</components>`
      )
    ).join('');
    await expectRefusal(
      simple(object(1, tetrahedron()) + levels, item(13)),
      'limit-exceeded'
    );
    const chain = Array.from({ length: 40 }, (_, level) =>
      object(
        level + 2,
        `<components><component objectid="${level + 1}"/></components>`
      )
    ).join('');
    await expectRefusal(
      simple(object(1, tetrahedron()) + chain, item(41)),
      'limit-exceeded'
    );
    await expectRefusal(
      simple(
        object(1, '<components><component objectid="2"/></components>') +
          object(2, '<components><component objectid="1"/></components>')
      ),
      'invalid-data'
    );
  });

  test('refuses an unending tag and deep nesting', async () => {
    await expectRefusal(
      threeMf(`<model a="${'x'.repeat(200_000)}"/>`),
      'limit-exceeded'
    );
    await expectRefusal(
      threeMf(modelXml('<a>'.repeat(100) + '</a>'.repeat(100))),
      'limit-exceeded'
    );
  });

  test('indexes slicer volumes, so their count does not multiply work', async () => {
    const triangles = 200_000;
    const mesh = tetrahedron().replace(
      /<triangles>[\s\S]*<\/triangles>/,
      `<triangles>${'<triangle v1="0" v2="2" v3="1"/>'.repeat(triangles)}</triangles>`
    );
    const volumes = Array.from(
      { length: 20_000 },
      (_, index) =>
        `<volume firstid="${triangles + index}" lastid="${triangles + index}"/>`
    ).join('');
    const model = await parse3mf(
      threeMf(modelXml(object(1, mesh), item(1)), {
        'Metadata/Slic3r_PE_model.config': `<config><object id="1">${volumes}</object></config>`,
      })
    );
    expect(model.positions).toHaveLength(triangles * 9);
  });

  test('shares one mesh between slicer objects without volumes', async () => {
    const model = await parse3mf(
      threeMf(
        modelXml(
          object(1, tetrahedron()) +
            object(2, '<components><component objectid="1"/></components>') +
            object(3, '<components><component objectid="1"/></components>'),
          item(2) + item(3)
        ),
        {
          'Metadata/model_settings.config':
            '<config><object id="2"/><object id="3"/></config>',
        }
      )
    );
    expect(model.draws).toEqual([{ start: 0, count: 12, copies: 2 }]);
  });

  test('keeps the whole mesh when slicer volumes overlap', async () => {
    const volume = (first: number, last: number, type: string) =>
      `<volume firstid="${first}" lastid="${last}">
        <metadata key="volume_type" value="${type}"/></volume>`;
    for (const volumes of [
      // Hidden spans that sum past the mesh, though triangle 3 is drawn.
      volume(0, 2, 'NegativeVolume') + volume(0, 2, 'NegativeVolume'),
      // A drawn span first in the file, covering a hidden one.
      volume(0, 3, 'ModelPart') + volume(1, 2, 'NegativeVolume'),
    ]) {
      const model = await parse3mf(
        threeMf(modelXml(object(1, tetrahedron()), item(1)), {
          'Metadata/Slic3r_PE_model.config': `<config><object id="1">${volumes}</object></config>`,
        })
      );
      expect(model.positions).toHaveLength(4 * 9);
      expect(model.warnings).toEqual([]);
    }
  });

  test('ends a namespace binding with the element that made it', async () => {
    const mesh = tetrahedron();
    const shadowing = await parse3mf(
      simple(
        `<x:note xmlns:x="urn:x" xmlns="urn:other" xmlns:p="urn:other"/>` +
          object(1, mesh) +
          object(2, '<components><component objectid="1"/></components>'),
        item(2)
      )
    );
    expect(shadowing.positions).toHaveLength(36);
    // A foreign element that borrows a core name is not geometry.
    const foreign = await parse3mf(
      simple(
        object(
          1,
          mesh.replace(
            '</vertices>',
            '<vertex xmlns="urn:other" x="900" y="0" z="0"/></vertices>'
          )
        )
      )
    );
    expect(foreign.bounds.max[0]).toBe(10);
    // Core geometry written with a prefix is still core.
    const prefixed = mesh.replace(/<(\/?)(vertex|triangle)\b/g, '<$1c:$2');
    const model = await parse3mf(
      simple(
        object(1, prefixed),
        item(1),
        `unit="millimeter" xmlns:c="${CORE}"`
      )
    );
    expect(model.positions).toHaveLength(36);
  });

  test('takes only the OPC root relationship, resolved in the package', async () => {
    const relations = (xml: string) =>
      threeMf(modelXml(object(1, tetrahedron()), item(1)), {
        '_rels/.rels': xml,
        '3D/other.model': modelXml(object(1, tetrahedron(30)), item(1)),
      });
    const record =
      /<Relationship Target[^>]*\/>/.exec(RELATIONSHIPS)?.[0] ?? '';
    const lookalike = record.replace('3dmodel.model', 'other.model');
    for (const extra of [
      `<x:Relationship xmlns:x="urn:x" ${lookalike.slice('<Relationship '.length)}`,
      `<nest>${lookalike}</nest>`,
    ]) {
      const model = await parse3mf(
        relations(
          RELATIONSHIPS.replace('</Relationships>', `${extra}</Relationships>`)
        )
      );
      expect(model.bounds.max[0]).toBe(10);
    }
    const dotted = await parse3mf(
      relations(
        RELATIONSHIPS.replace(
          '/3D/3dmodel.model',
          './Metadata/../3D/./other.model'
        )
      )
    );
    expect(dotted.bounds.max[0]).toBe(30);
    for (const xml of [
      RELATIONSHIPS.replace(record, record + lookalike),
      RELATIONSHIPS.replace('Id="rel0"', 'TargetMode="External"'),
      RELATIONSHIPS.replace('/3D/3dmodel.model', '../3D/3dmodel.model'),
      RELATIONSHIPS.replace(/ xmlns="[^"]*"/, ''),
    ])
      await expectRefusal(relations(xml), 'invalid-data');
  });

  test('refuses part names that differ only in case', async () => {
    await expectRefusal(
      threeMf(modelXml(object(1, tetrahedron()), item(1)), {
        '3D/3DModel.model': modelXml(object(1, tetrahedron(30)), item(1)),
      }),
      'invalid-data'
    );
  });

  test('needs the package to declare each model part a 3D model', async () => {
    const model = modelXml(object(1, tetrahedron()), item(1));
    for (const types of [
      '<Types/>',
      CONTENT_TYPES.replace(/ <Default Extension="model"[^>]*\/>/, ''),
      CONTENT_TYPES.replace('3dmanufacturing-3dmodel+xml', 'something+xml'),
      CONTENT_TYPES.replace(
        '</Types>',
        '<Override PartName="/3D/3dmodel.model" ContentType="text/xml"/></Types>'
      ),
    ])
      await expectRefusal(
        threeMf(model, { '[Content_Types].xml': types }),
        'invalid-data'
      );
  });

  test('refuses text outside the root and characters XML lacks', async () => {
    const model = modelXml(object(1, tetrahedron()), item(1));
    for (const xml of [
      `junk${model}`,
      `${model}junk`,
      `${model}<![CDATA[x]]>`,
      model.replace('<metadata', '<metadata a="&#0;"'),
      model.replace('<metadata', '<metadata a="&#xD800;"'),
    ])
      await expectRefusal(threeMf(xml), 'invalid-data');
    await parse3mf(threeMf(`\uFEFF${model}\r\n<!-- after -->\n`));
  });

  test('measures the tag limit in bytes', async () => {
    const wide = modelXml(
      object(1, tetrahedron()),
      item(1),
      `unit="millimeter" a="${'\u20AC'.repeat(30_000)}"`
    );
    await expectRefusal(threeMf(wide), 'limit-exceeded');
  });

  test('keeps distant copies apart in the uploaded placements', async () => {
    const far = 1_000_000_000;
    const model = await parse3mf(
      simple(
        object(1, tetrahedron()),
        item(1, `1 0 0 0 1 0 0 0 1 ${far} 0 0`) +
          item(1, `1 0 0 0 1 0 0 0 1 ${far + 20} 0 0`)
      )
    );
    const placements = model.placements!;
    expect(placements[15 + 9]! - placements[9]!).toBe(20);
    expect(model.bounds.min[0]).toBe(placements[9]!);
    expect(model.bounds.max[0]).toBe(placements[15 + 9]! + 10);
  });

  test('calls a package past the archive limits too large', async () => {
    await expectRefusal(one, 'limit-exceeded', { maxEntries: 2 });
  });

  test('refuses broken references, numbers and packages', async () => {
    const mesh = tetrahedron();
    for (const bytes of [
      simple(object(1, mesh.replace('v3="1"', 'v3="4"'))),
      simple(object(1, mesh.replace('x="10"', 'x="NaN"'))),
      simple(object(1, mesh.replace('x="10"', 'x="1e999"'))),
      simple(object(1, mesh), item(2)),
      simple(object(1, mesh), item(1, '1 0 0')),
      simple(object(1, mesh), ''),
      simple(object(1, mesh, 'pid="9"')),
      simple(object(1, mesh), item(1), 'unit="parsec"'),
      threeMf(modelXml(object(1, mesh), item(1)).slice(0, -20)),
      zipParts({ '[Content_Types].xml': CONTENT_TYPES }),
      one.subarray(0, one.length - 30),
    ])
      await expectRefusal(bytes, 'invalid-data');
    await expectRefusal(
      simple(
        object(1, mesh),
        item(1),
        'requiredextensions="b" xmlns:b="urn:beams"'
      ),
      'unsupported-geometry'
    );
  });
});

import { createLucideIcon } from 'lucide-react'

// Hand-drawn glyphs in the Lucide stroke convention (24x24 grid, stroke-width 2, round
// caps/joins, currentColor) for concepts the installed Lucide set does not cover.
// createLucideIcon makes them full LucideIcon citizens, so the shared registry can hold
// Lucide exports and these glyphs interchangeably.

// A collection folder containing narrowing filter lines.
export const SmartCollectionIcon = createLucideIcon('SmartCollection', [
  [
    'path',
    {
      key: 'folder',
      d: 'M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2Z'
    }
  ],
  ['path', { key: 'filter', d: 'M8 10h8M10 13h4M11.5 16h1' }]
])

// Petri dish with colonies.
export const PetriDishIcon = createLucideIcon('PetriDish', [
  ['ellipse', { cx: '12', cy: '6.5', rx: '8.5', ry: '3' }],
  ['path', { d: 'M3.5 6.5v7c0 1.66 3.8 3 8.5 3s8.5-1.34 8.5-3v-7' }],
  ['circle', { cx: '8', cy: '11', r: '1' }],
  ['circle', { cx: '15', cy: '12', r: '1' }],
  ['circle', { cx: '11', cy: '14.5', r: '1' }]
])

// Aromatic (benzene) ring: hexagon with an inner circle.
export const MoleculeIcon = createLucideIcon('Molecule', [
  ['polygon', { points: '12 3 19.8 7.5 19.8 16.5 12 21 4.2 16.5 4.2 7.5' }],
  ['circle', { cx: '12', cy: '12', r: '4' }]
])

// Owl wearing a mortarboard, reserved for the built-in Reviewer identity.
export const OwlScholarIcon = createLucideIcon('OwlScholar', [
  ['path', { d: 'm6 6 6-3 6 3-6 3zM18 6v3' }],
  ['path', { d: 'M5 10v7a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-7' }],
  ['path', { d: 'm5 10-1-2 4 2m11 0 1-2-4 2' }],
  ['circle', { cx: '9', cy: '13.5', r: '2' }],
  ['circle', { cx: '15', cy: '13.5', r: '2' }],
  ['path', { d: 'M9 13.5h.01M15 13.5h.01' }],
  ['path', { d: 'm11.2 16 .8 1 .8-1' }]
])

// Adapted from Lucide PackagePlus with the .science conversation bubble and share mark.
export const SciencePackageIcon = createLucideIcon('SciencePackage', [
  [
    'path',
    {
      key: 'box',
      d: 'M20 9V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 2 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l1-.571'
    }
  ],
  ['path', { key: 'lid', d: 'M2.29 7 11 12l8.71-5' }],
  ['path', { key: 'edge', d: 'M11 12v10' }],
  ['path', { key: 'seam', d: 'm6.5 4.27 9 5.15' }],
  [
    'path',
    {
      key: 'conversation',
      fill: 'currentColor',
      stroke: 'none',
      d: 'M4.398445 12.065798Q4.398445 11.188225 5.216088 11.655449L7.783912 13.122776Q8.601555 13.590003 8.601555 14.467575V16.459824Q8.601555 17.337397 7.783912 16.870172L5.659022 15.65595Q5.428081 15.523985 5.229119 15.64123L4.686943 15.960726Q4.398445 16.130734 4.398445 15.795872Z'
    }
  ],
  ['path', { key: 'links', d: 'm21 14-5 3 5 3' }],
  ['circle', { key: 'share-left', cx: '16', cy: '17', r: '1' }],
  ['circle', { key: 'share-top', cx: '21', cy: '14', r: '1' }],
  ['circle', { key: 'share-bottom', cx: '21', cy: '20', r: '1' }]
])

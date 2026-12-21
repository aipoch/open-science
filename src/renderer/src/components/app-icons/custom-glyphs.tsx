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

// Keep the original .science artwork's two line weights even inside heavier file and menu icons.
export const SciencePackageIcon = createLucideIcon('SciencePackage', [
  [
    'path',
    {
      key: 'box',
      strokeWidth: '1',
      d: 'M21.25 8.7V7.65A2.1 2.1 0 0 0 20.128996 5.792161L12.713996 1.884796A2.1 2.1 0 0 0 10.756004 1.884796L3.341004 5.792161A2.1 2.1 0 0 0 2.22 7.65V16.35A2.1 2.1 0 0 0 3.341004 18.207839L10.756004 22.115204A2.1 2.1 0 0 0 12.713996 22.115204L14.263996 21.298425M2.559614 6.504992L11.735 11.34L20.910386 6.504992M11.735 11.34V22.357365M7.00447 3.861682L16.46553 8.847227'
    }
  ],
  [
    'path',
    {
      key: 'conversation',
      strokeWidth: '1',
      d: 'M5.3 9.7697L8.66 11.5403C9.4056 11.9332 10.01 12.9546 10.01 13.8217L10.01 17.1217C10.01 17.9888 9.4056 18.3732 8.66 17.9803L6.58 16.8842L4.77 17.0504L5.12 16.1149C4.4944 15.7852 3.95 14.7954 3.95 13.9283L3.95 10.6283C3.95 9.7612 4.5544 9.3768 5.3 9.7697Z'
    }
  ],
  [
    'path',
    {
      key: 'helix',
      strokeWidth: '0.8',
      d: 'M6.01 11.4189C6.01 12.308793 6.476227 12.551981 6.98 12.955 7.574802 13.430842 7.95 13.55649 7.95 13.998386 7.95 14.57031 7.321512 14.644735 6.98 14.795 6.466967 15.020735 6.18573 14.9889 6.01 15.3089M7.95 12.4411C7.77427 12.7611 7.493033 12.729265 6.98 12.955 6.638488 13.105265 6.01 13.17969 6.01 13.751614 6.01 14.19351 6.385198 14.319158 6.98 14.795 7.483773 15.198019 7.95 15.441207 7.95 16.3311'
    }
  ],
  [
    'path',
    {
      key: 'links',
      strokeWidth: '0.8',
      d: 'M20.2457 13.2805L16.8043 15.2695M16.8043 16.4305L20.2457 18.4195'
    }
  ],
  ['circle', { key: 'share-left', strokeWidth: '0.8', cx: '15.8', cy: '15.85', r: '1.16' }],
  ['circle', { key: 'share-top', strokeWidth: '0.8', cx: '21.25', cy: '12.7', r: '1.16' }],
  ['circle', { key: 'share-bottom', strokeWidth: '0.8', cx: '21.25', cy: '19', r: '1.16' }]
])

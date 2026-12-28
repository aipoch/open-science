import { readFile } from 'node:fs/promises'
import {
  createReproductionRecipes,
  type ReproductionEvidence,
  type ReproductionRecipes,
  type SealArtifactReproducibilityRecipeInput
} from '@aipoch/reproducibility'
import type { ArtifactReproducibilityRecipe } from '../../shared/artifact-provenance'
import { copyFileWithinBudget, digestFileWithinBudget } from '../bounded-file-io'
import {
  legacyRecipeInputPath,
  notebookPromptInputPath
} from '../notebook/prompt-input-materialization'
import { resolveStorageKey, storageKey } from './provenance-storage'

// Host storage layout and file IO policy never cross into the package implementation.
export const reproductionEvidence = (storageRoot: string): ReproductionEvidence => ({
  resolveFile: (key) => resolveStorageKey(storageRoot, key),
  readEnvironmentLock: (checksum, signal) =>
    readFile(
      resolveStorageKey(
        storageRoot,
        storageKey('runtime', 'provenance', 'environment-locks', checksum + '.json')
      ),
      { encoding: 'utf8', signal }
    )
})
const fileIO = { copyFile: copyFileWithinBudget, digestFile: digestFileWithinBudget }
const current = createReproductionRecipes({
  inputPath: notebookPromptInputPath,
  fileIO
})

const legacy = createReproductionRecipes({ inputPath: legacyRecipeInputPath, fileIO })

// Match one complete seal. Individual aliases must never be mixed within a recipe.
export const matchingReproductionRecipes = (
  recipe: ArtifactReproducibilityRecipe,
  input: SealArtifactReproducibilityRecipeInput
): ReproductionRecipes | undefined =>
  [current, legacy].find((recipes) =>
    recipes.artifactReproducibilityRecipeMatchesSnapshot(recipe, input)
  )

export const reproductionRecipes: ReproductionRecipes = {
  ...current,
  artifactReproducibilityRecipeMatchesSnapshot: (recipe, input) =>
    matchingReproductionRecipes(recipe, input) !== undefined
}

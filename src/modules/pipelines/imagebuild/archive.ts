import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * docs/BUILDKIT.md B3 — an image that was built but never loaded into the
 * Docker daemon: BuildKit's `type=docker` tarball, kept on the worker for the
 * rest of the run. The tarball is both a `docker save` archive (trivy reads it
 * as one) and an OCI image layout (`index.json` + `blobs/`), so the scan reads
 * the same bytes `docker-push` later sends, and the push keeps BuildKit's
 * manifest — the digest that is signed is the digest that was built.
 */
export interface ImageArchive {
  /** the reference the image was built as */
  tag: string
  /** the tarball on the worker */
  path: string
  /** the folder holding it, removed with it */
  dir: string
  bytes: number
  /** B4 — an image index (several platforms): an OCI archive the daemon cannot load */
  index?: boolean
  /** B4 — the platforms it was built for, when given */
  platforms?: string[]
}

export async function newArchivePath(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'ibrahim-image-'))
  return { dir, path: join(dir, 'image.tar') }
}

export async function archiveSize(path: string): Promise<number> {
  return (await stat(path)).size
}

export async function removeArchive(archive: { dir: string }): Promise<void> {
  await rm(archive.dir, { recursive: true, force: true }).catch(() => {})
}

/**
 * The images a run built as archives, by tag. A later `docker-build` of the
 * same tag replaces (and deletes) the earlier tarball; the run removes them
 * all when it ends.
 */
export class RunImageArchives {
  private readonly byTag = new Map<string, ImageArchive>()

  get(tag: string): ImageArchive | null {
    return this.byTag.get(tag) ?? null
  }

  async set(archive: ImageArchive): Promise<void> {
    const old = this.byTag.get(archive.tag)
    this.byTag.set(archive.tag, archive)
    if (old && old.path !== archive.path) await removeArchive(old)
  }

  /** forget a tag and delete its file (it was loaded into the daemon instead) */
  async drop(tag: string): Promise<void> {
    const old = this.byTag.get(tag)
    this.byTag.delete(tag)
    if (old) await removeArchive(old)
  }

  async removeAll(): Promise<void> {
    const all = [...this.byTag.values()]
    this.byTag.clear()
    await Promise.all(all.map(removeArchive))
  }
}

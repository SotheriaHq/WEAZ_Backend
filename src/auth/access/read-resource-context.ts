import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ContentTarget, SavedAudienceTarget } from 'src/common/content-audience';

export type FileReadSource = { type: 'DESIGN' | 'COLLECTION' | 'PRODUCT'; id: string; viewer?: string;
  allowDeletedByOwner?: boolean };
export type AuthorizedDisplayFile = { fileId: string; source: FileReadSource };
export type FileReadResource = { type: 'FILE'; id: string; viewer?: string; role?: string;
  publicOnly: boolean; key: string; assetVersion: number; variantKey?: string; expectedFileType?: string;
  source?: FileReadSource; brandLogoId?: string; privateCollectionsEnabled: boolean };
export type SavedClipsReadResource = { type: 'SAVED_CLIPS'; id: string; viewer: string; targets: ReadonlyArray<Readonly<{ type: SavedAudienceTarget; id: string }>>; allowDeletedByOwner?: never };
export type ReadResource = { type: ContentTarget | 'STORE_COLLECTION'; id: string; viewer?: string;
  allowDeletedByOwner?: boolean } | FileReadResource | SavedClipsReadResource;
export type ReadResourceScope = { open: boolean; resources: Map<string, ReadResource>;
  actor?: Readonly<{ id: string; role?: string }> };
export const readResourceContext = new AsyncLocalStorage<ReadResourceScope>();

export function rememberReadResource(resource: ReadResource): void {
  const scope = readResourceContext.getStore();
  if (!scope) return;
  if (!scope.open) throw new ConflictException('This request ended. Start it again.');
  // One aggregate witness per viewer keeps saved-list fencing bounded even
  // for existing lists larger than the ordinary per-response witness cap.
  if (resource.type === 'SAVED_CLIPS') {
    const key = JSON.stringify([resource.type, resource.viewer]);
    const prior = scope.resources.get(key);
    if (!prior && scope.resources.size >= 1024) throw new ServiceUnavailableException('Too many access constraints in one response. Request a smaller page.');
    const targets = new Map<string, Readonly<{ type: SavedAudienceTarget; id: string }>>();
    for (const target of [...(prior?.type === 'SAVED_CLIPS' ? prior.targets : []), ...resource.targets]) {
      targets.set(JSON.stringify([target.type,target.id]), Object.freeze({ ...target }));
    }
    scope.resources.set(key, Object.freeze({ ...resource, targets: Object.freeze([...targets.values()]) }));
    return;
  }
  const key = resource.type === 'FILE'
    ? JSON.stringify([resource.type, resource.id, resource.viewer, resource.role, resource.publicOnly,
      resource.key, resource.assetVersion, resource.variantKey, resource.expectedFileType, resource.privateCollectionsEnabled,
      resource.source?.type, resource.source?.id, resource.source?.viewer, resource.source?.allowDeletedByOwner === true, resource.brandLogoId])
    : JSON.stringify([resource.type, resource.id, resource.viewer, resource.allowDeletedByOwner === true]);
  if (!scope.resources.has(key) && scope.resources.size >= 1024)
    throw new ServiceUnavailableException('Too many access constraints in one response. Request a smaller page.');
  scope.resources.set(key, resource.type === 'FILE'
    ? Object.freeze({ ...resource, source: resource.source ? Object.freeze({ ...resource.source }) : undefined })
    : Object.freeze({ ...resource }));
}

// Compile only: an unused @ts-expect-error means a contract has become too permissive.
import { createPorts, installPort } from '../../src/shared/ports.js';
import { normalizeMusicSong } from '../../src/netease/models.js';
import { backupData } from '../../src/storage/backup-schema.js';

const ports = createPorts(['playback', 'queue']);
// @ts-expect-error An unregistered handle must not be usable.
ports.lyrics.initialize();
// @ts-expect-error A queue cannot be installed as the playback service.
installPort(ports.playback, ports.queue);
// @ts-expect-error Transport state is exposed through read-only getters.
ports.playback.playbackState.duration = 1;
// @ts-expect-error Unsupported states must not reach the view.
const badStatus: typeof ports.playback.playbackState.status = 'buffer';

const song = normalizeMusicSong({ id: 1 });
// @ts-expect-error The normalized field uses milliseconds.
song.durationMS;
declare const track: NonNullable<ReturnType<typeof backupData>['playlist']>['tracks'][number];
if (track.type === 'local') {
    // @ts-expect-error Local backups use file identity, not a cloud song ID.
    track.id;
}

const HISTORY_LIMIT = 32;

// The base list keeps its source identity. Manual entries only affect playback order.
export class PlaybackPlan {
    constructor() { this.reset([]); }

    reset(base) {
        this.baseStructureRevision = (this.baseStructureRevision || 0) + 1;
        this.base = base;
        this.shuffle = null;
        this.items = base.slice();
        this.index = -1;
        this.baseIndex = -1;
        this.manual = [];
        this.manualSet = new Set();
        this.pending = [];
        this.history = [];
        this.forward = [];
        this.revision = (this.revision || 0) + 1;
        this.indexes = new Map();
        this.songIndexes = new Map();
        this.items.forEach((track, index) => this.indexTrack(track, index));
    }

    get current() { return this.items[this.index] || null; }
    get isTemporary() { return this.manualSet.has(this.current); }
    get temporary() { return this.isTemporary ? [this.current, ...this.pending] : this.pending.slice(); }

    indexOf(track) { return this.indexes.get(track) ?? -1; }

    indexTrack(track, index) {
        if (!this.indexes.has(track)) this.indexes.set(track, index);
        const id = Number(track?.songId || track?.songData?.id);
        if (!track?.netease || !Number.isSafeInteger(id) || id <= 0) return;
        const previous = this.songIndexes.get(id);
        if (previous === undefined) this.songIndexes.set(id, index);
        else if (Array.isArray(previous)) previous.push(index);
        else this.songIndexes.set(id, [previous, index]);
    }

    findSongIndexes(id) {
        const indexes = this.songIndexes.get(Number(id));
        return indexes === undefined ? [] : Array.isArray(indexes) ? indexes : [indexes];
    }

    rebuild(selected = this.current, force = false) {
        const keep = new Set([...this.pending, ...this.history, ...this.forward, selected]);
        const retained = this.manual.filter(track => keep.has(track));
        if (!force && retained.length === this.manual.length && this.items.length === this.base.length + retained.length) {
            this.index = selected ? this.indexOf(selected) : -1;
            this.revision++;
            return;
        }
        this.manual = retained;
        this.manualSet = new Set(this.manual);
        this.items.length = 0;
        for (const track of this.base) this.items.push(track);
        for (const track of this.manual) this.items.push(track);
        this.indexes = new Map();
        this.songIndexes = new Map();
        this.items.forEach((track, index) => this.indexTrack(track, index));
        this.index = selected ? this.indexOf(selected) : -1;
        this.revision++;
    }

    setIndex(index) {
        this.index = index;
        if (index >= 0 && index < this.base.length) this.baseIndex = index;
        else if (index < 0 && !this.current) this.baseIndex = -1;
    }

    select(index, remember = true) {
        const target = this.items[index];
        if (!target) return -1;
        const previous = this.current;
        if (remember && previous && previous !== target) {
            this.history.push(previous);
            if (this.history.length > HISTORY_LIMIT) this.history.shift();
            if (this.forward.at(-1) === target) this.forward.pop();
            else this.forward = [];
        }
        this.pending = this.pending.filter(track => track !== target);
        if (index < this.base.length) {
            this.baseIndex = index;
            if (this.shuffle?.pool.at(-1) === target) this.shuffle.pool.pop();
            else this.shuffle?.skipped.add(target);
        }
        this.rebuild(target);
        return this.index;
    }

    enqueue(tracks, next = false) {
        this.manual.push(...tracks);
        this.pending = next ? [...tracks, ...this.pending] : [...this.pending, ...tracks];
        this.forward = [];
        this.rebuild();
    }

    playNow(track) {
        this.manual.push(track);
        this.manualSet.add(track);
        this.items.push(track);
        this.indexTrack(track, this.items.length - 1);
        return this.select(this.items.length - 1);
    }

    resetShuffle() {
        this.shuffle = null;
    }

    shuffledIndex(random) {
        // Only selection consumes an entry, so prefetch and playback see the same draw.
        if (this.shuffle) {
            const { pool, skipped } = this.shuffle;
            while (pool.length && skipped.delete(pool.at(-1))) pool.pop();
        }
        if (!this.shuffle?.pool.length) {
            const pool = this.base.slice();
            if (!this.shuffle && this.baseIndex >= 0) pool.splice(this.baseIndex, 1);
            for (let i = pool.length - 1; i > 0; i--) {
                const j = Math.floor(random() * (i + 1));
                [pool[i], pool[j]] = [pool[j], pool[i]];
            }
            const last = pool.length - 1;
            if (pool[last] === this.base[this.baseIndex]) {
                const j = Math.floor(random() * last);
                [pool[last], pool[j]] = [pool[j], pool[last]];
            }
            this.shuffle = { pool, skipped: new Set() };
        }
        return this.indexOf(this.shuffle.pool.at(-1));
    }

    nextIndex(mode = 0, lockedIndex = null, random = Math.random) {
        const next = this.forward.at(-1) || this.pending[0];
        if (next) return this.indexOf(next);
        if (!this.base.length) return null;
        if (mode === 1 && this.base.length > 1) {
            return this.shuffledIndex(random);
        }
        return (this.baseIndex + 1) % this.base.length;
    }

    previousIndex() {
        let target;
        while (this.history.length && !target) {
            const candidate = this.history.pop();
            if (this.indexOf(candidate) >= 0) target = candidate;
        }
        if (target) {
            if (this.current) this.forward.push(this.current);
            return this.select(this.indexOf(target), false);
        }
        if (!this.base.length) return null;
        const index = this.isTemporary ? Math.max(0, this.baseIndex)
            : (this.baseIndex - 1 + this.base.length) % this.base.length;
        return this.select(index, false);
    }

    reconcile(baseIndex = this.baseIndex) {
        this.baseStructureRevision++;
        const selected = this.current;
        const manual = this.isTemporary;
        const oldIndexes = this.indexes;
        this.baseIndex = Math.max(-1, Math.min(baseIndex, this.base.length - 1));
        this.rebuild(manual || this.base.includes(selected) ? selected : this.base[this.baseIndex], true);
        if (!manual && this.current) this.baseIndex = this.index;
        if (this.shuffle) {
            const { pool, skipped } = this.shuffle;
            const kept = pool.filter(track => !skipped.has(track) && this.indexes.has(track));
            this.shuffle = { pool: kept, skipped: new Set() };
            for (const track of this.base) if (!oldIndexes.has(track)) this.addToShuffle(track);
            if (this.current) this.shuffle.skipped.add(this.current);
        }
        this.history = this.history.filter(track => this.indexOf(track) >= 0);
        this.forward = this.forward.filter(track => this.indexOf(track) >= 0);
    }

    addToShuffle(track) {
        const { pool } = this.shuffle;
        const i = Math.floor(Math.random() * (pool.length + 1));
        if (i < pool.length) pool.push(pool[i]);
        pool[i] = track;
    }

    appendBaseTracks(tracks) {
        if (!tracks.length) return;
        for (const track of tracks) this.base.push(track);
        // Only an existing temporary suffix needs reindexing on append.
        if (this.manual.length) return this.reconcile();
        for (const track of tracks) {
            this.indexTrack(track, this.items.length);
            this.items.push(track);
            if (this.shuffle) this.addToShuffle(track);
        }
        this.revision++;
        this.baseStructureRevision++;
    }

    replaceBaseTracks(tracks, index = this.baseIndex) {
        this.base.length = 0;
        for (const track of tracks) this.base.push(track);
        this.reconcile(index);
    }

    removeBaseTrack(index, selectedIndex = this.baseIndex) {
        this.base.splice(index, 1);
        this.reconcile(selectedIndex);
    }

    sortBaseTracks(compare) {
        this.base.sort(compare);
        this.reconcile();
    }

    clearPending() {
        this.pending = [];
        this.forward = [];
        this.rebuild();
    }

    detailEntries(mode, lockedIndex = null, loading = false) {
        if (mode === 2) return [];
        if (mode === 1) {
            const next = this.forward.at(-1) || this.pending[0] || this.items[lockedIndex];
            return next && next !== this.current ? [next] : [];
        }
        const result = [...this.forward].reverse().concat(this.pending).slice(0, 5);
        for (let offset = 1; result.length < 5 && offset <= this.base.length; offset++) {
            const index = this.baseIndex + offset;
            if (loading && index >= this.base.length) break;
            const track = this.base[index % this.base.length];
            if (track && track !== this.current) result.push(track);
        }
        return result;
    }

    restoreManual(state) {
        this.pending = state?.pending || [];
        this.manual = state?.current ? [state.current, ...this.pending] : this.pending.slice();
        const selected = state?.current || this.current;
        this.rebuild(selected, true);
    }
}

/** Control and recording ownership vocabulary shared by the Host state and the panel. */
/**
 * Background CUA recordings deliberately keep mode:'manual' for compatibility.
 * Origin is the authoritative discriminator; never infer ownership from mode alone.
 */
export function recordingOwnerOf(recording) {
    if (recording === undefined)
        return undefined;
    if (recording.origin === 'kvm-cua')
        return 'kvm-cua';
    return recording.mode === 'ai' ? 'smart' : 'manual';
}
export function isCuaRecording(recording) {
    return recording?.origin === 'kvm-cua';
}

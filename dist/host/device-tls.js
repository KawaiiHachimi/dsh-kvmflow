/** Shared HTTPS/WSS transport. Never send credentials before the pin matches. */
import https from 'node:https';
import tls from 'node:tls';
import { isIP } from 'node:net';
import { secureOrigin, normalizeFingerprint } from './device.js';
const TIMEOUT = 8000;
export class DeviceTlsError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
function certificate(origin, done) {
    const host = origin.hostname.replace(/^\[|\]$/g, '');
    const socket = tls.connect({ host, port: Number(origin.port || 443), servername: isIP(host) ? undefined : host,
        // No HTTP data is sent on this socket until the configured pin matches.
        rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    const fail = () => {
        socket.removeListener('timeout', fail);
        socket.destroy();
        done(new DeviceTlsError('TLS', 'Cannot establish a TLS connection to KVM.'));
    };
    socket.setTimeout(TIMEOUT, fail);
    socket.once('error', fail);
    socket.once('secureConnect', () => {
        socket.removeListener('error', fail);
        socket.removeListener('timeout', fail);
        socket.setTimeout(0);
        done(null, socket);
    });
}
export function inspectCertificate(address) {
    const origin = new URL(secureOrigin(address));
    return new Promise((resolve, reject) => certificate(origin, (err, socket) => {
        if (err)
            return reject(err);
        const fingerprint = socket.getPeerCertificate().fingerprint256;
        socket.destroy();
        if (fingerprint)
            resolve(fingerprint);
        else
            reject(new DeviceTlsError('TLS', 'Missing KVM certificate.'));
    }));
}
export function deviceAgent(origin, fingerprint) {
    const agent = new https.Agent({ keepAlive: true, maxSockets: 8, maxCachedSessions: 0 });
    const pin = normalizeFingerprint(fingerprint);
    if (pin) {
        // Async Agent factory must withhold the socket until certificate verification completes.
        Object.assign(agent, { createConnection: (_, done) => {
                certificate(origin, (error, socket) => {
                    if (error)
                        return done(error);
                    if (socket.getPeerCertificate().fingerprint256 !== pin) {
                        socket.destroy();
                        return done(new DeviceTlsError('CERT_CHANGED', 'KVM certificate changed. Verify the fingerprint in Devices.'));
                    }
                    done(null, socket);
                });
            } });
    }
    return agent;
}

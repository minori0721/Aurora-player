// @ts-check
// Stable handles allow two-way cooperation without circular ES module imports.
/**
 * @template {keyof import('../services.js').Services} K
 * @param {K[]} names
 * @returns {Pick<import('../services.js').Services, K>}
 */
export function createPorts(names) {
    if (new Set(names).size !== names.length) throw new Error('Duplicate service name');
    // Handles acquire their service members during installation, before initialization.
    return /** @type {Pick<import('../services.js').Services, K>} */ (
        Object.fromEntries(names.map(name => [name, Object.create(null)]))
    );
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} target
 * @param {NoInfer<T>} service
 */
export function installPort(target, service) {
    if (Reflect.ownKeys(target).length) throw new Error('Service already installed');
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(service));
}

/**
 * @template {object} T
 * @param {T} ports
 */
export function sealPorts(ports) {
    for (const [name, service] of Object.entries(ports)) {
        if (!Reflect.ownKeys(service).length) throw new Error(`Service not installed: ${name}`);
        Object.freeze(service);
    }
    return Object.freeze(ports);
}

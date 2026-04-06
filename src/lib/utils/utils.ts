
export function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function isValidUUID(uuid: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid);
}

export function createSimpleHash(input: unknown): string {
  // Serializar cualquier tipo de input
  let str: string;

  if (input === null) {
    str = 'null';
  } else if (input === undefined) {
    str = 'undefined';
  } else if (typeof input === 'object') {
    // Ordenar keys para consistencia
    str = JSON.stringify(input, Object.keys(input || {}).sort());
  } else {
    str = String(input);
  }

  // Algoritmo de hash simple pero efectivo
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convertir a 32-bit integer
  }

  // Retornar como hexadecimal
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function isObject(item: any) {
  return item && typeof item === 'object' && !Array.isArray(item);
}

export function mergeById<T = any>(target: T, source: T): T {
  // Si source es undefined, mantener target
  if (source === undefined) return target;
  // Si target es undefined, usar source
  if (target === undefined) return source;

  // Ambos son objetos
  if (isObject(target) && isObject(source)) {
    const _target = target as object;
    const _source = source as object;
    // Si ambos tienen id y son diferentes, reemplazar target por source
    if ('id' in _target && 'id' in _source && _target.id !== _source.id) {
      return source;
    }
    // En cualquier otro caso (mismo id o al menos uno sin id), fusionar propiedades
    const result = { ..._target } as any;
    for (const key in source) {
      result[key] = mergeById(result[key], _source[key as keyof typeof _source]);
    }
    return result as T;
  }

  // Ambos son arrays
  if (Array.isArray(target) && Array.isArray(source)) {
    // Mapa de elementos de target por id para búsqueda rápida
    const targetMap = new Map();
    target.forEach(item => {
      if (isObject(item) && 'id' in item) {
        targetMap.set(item.id, item);
      }
    });

    // Construir nuevo array recorriendo source
    const result = [];
    for (const sourceItem of source) {
      if (isObject(sourceItem) && 'id' in sourceItem) {
        const targetItem = targetMap.get(sourceItem.id);
        if (targetItem !== undefined) {
          // Coincide id: fusionar recursivamente
          result.push(mergeById(targetItem, sourceItem));
        } else {
          // Nuevo elemento sin correspondencia
          result.push(sourceItem);
        }
      } else {
        // Elemento sin id: se añade tal cual
        result.push(sourceItem);
      }
    }
    return result as T;
  }

  // Para cualquier otro tipo (primitivos, etc.), reemplazar con source
  return source;
}

/**
 * Obtiene las clases de columna para un sistema de grid responsive
 * @param {number} columns - Número de columnas que debe ocupar (1-12)
 * @returns {string} Clases de Tailwind CSS
 */
export function getColumnClasses(columns: number | string = 12): string {
  // Aseguramos que esté en el rango 1-12
  const index = Math.min(11, Math.max(0, (parseInt(String(columns || 12))) - 1));

  const classes = [
    'col-span-12 sm:col-span-12 md:col-span-4 lg:col-span-3 xl:col-span-2 2xl:col-span-1',
    'col-span-12 sm:col-span-6 md:col-span-4 lg:col-span-3 xl:col-span-2',
    'col-span-12 sm:col-span-6 md:col-span-4 lg:col-span-3',
    'col-span-12 sm:col-span-6 md:col-span-4',
    'col-span-12 sm:col-span-6 md:col-span-5',
    'col-span-12 sm:col-span-6',
    'col-span-12 sm:col-span-8 md:col-span-7',
    'col-span-12 sm:col-span-8 md:col-span-8',
    'col-span-12 sm:col-span-12 md:col-span-8 lg:col-span-9',
    'col-span-12 sm:col-span-12 md:col-span-8 lg:col-span-9 xl:col-span-10',
    'col-span-12 sm:col-span-12 md:col-span-8 lg:col-span-9 xl:col-span-10 2xl:col-span-11',
    'col-span-12'
  ];

  return classes[index];
}
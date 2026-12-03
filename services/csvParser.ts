import { Sample } from '../types';

declare var Papa: any;

type ParseResult = {
    wavelengths: number[];
    samples: Sample[];
    analyticalProperty: string;
};

export function preprocessCSVText(rawText: string): { cleanText: string, delimiter: string } {
    // Eliminar BOM UTF-8 (común en exportaciones CSV UTF-8 de Excel)
    const noBomText = rawText.replace(/^\uFEFF/, '');
    const lines = noBomText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    const dataLines = lines.filter(l => !l.startsWith('#') && !l.startsWith('*') && !l.startsWith(';'));

    if (dataLines.length === 0) {
        return { cleanText: noBomText, delimiter: ',' };
    }

    let semiCount = 0;
    let tabCount = 0;
    let commaCount = 0;
    let spaceCount = 0;

    const sampleSize = Math.min(dataLines.length, 20);
    for (let i = 0; i < sampleSize; i++) {
        const line = dataLines[i];
        if (line.includes(';')) semiCount++;
        if (line.includes('\t')) tabCount++;
        if (line.includes(',')) commaCount++;
        const partsBySpace = line.split(/\s+/);
        if (partsBySpace.length >= 2) spaceCount++;
    }

    let delimiter = ',';
    if (semiCount >= sampleSize * 0.8) {
        delimiter = ';';
    } else if (tabCount >= sampleSize * 0.8) {
        delimiter = '\t';
    } else if (spaceCount >= sampleSize * 0.8 && commaCount < sampleSize * 0.2) {
        delimiter = ' ';
    } else if (commaCount >= sampleSize * 0.8) {
        delimiter = ',';
    }

    // Detectar coma decimal solo si el separador de columnas NO es la coma
    let isCommaDecimal = false;
    if (delimiter !== ',') {
        let commasFound = 0;
        for (let i = 0; i < sampleSize; i++) {
            if (/\d,\d/.test(dataLines[i])) commasFound++;
        }
        if (commasFound >= sampleSize * 0.5) {
            isCommaDecimal = true;
        }
    }

    let cleanText = noBomText;
    if (isCommaDecimal) {
        // Reemplazar solo comas decimales entre dígitos para no alterar texto en IDs
        cleanText = cleanText.replace(/(\d),(\d)/g, '$1.$2');
    }

    // Estandarizar delimitador de espacios múltiples a coma (conservando tabuladores)
    if (delimiter === ' ') {
        const processedLines = lines.map(line => {
            if (line.startsWith('#') || line.startsWith('*') || line.startsWith(';')) return line;
            return line.replace(/\s+/g, ',');
        });
        cleanText = processedLines.join('\n');
        delimiter = ',';
    }

    return { cleanText, delimiter };
}

function toStrictNumber(value: unknown): number {
    if (typeof value === 'number') return value;
    const str = String(value ?? '').trim();
    if (str === '') return NaN;
    return Number(str);
}

export function parseCSV(
    fileOrString: File | string,
    onComplete: (results: ParseResult) => void,
    hasAnalyticalProperty: boolean = true
) {
    if (fileOrString instanceof File) {
        const reader = new FileReader();
        reader.onload = (e) => {
            const text = e.target?.result as string;
            if (!text) {
                alert("No se pudieron leer los datos del archivo.");
                return;
            }
            processCSVText(text, fileOrString.name, onComplete, hasAnalyticalProperty);
        };
        reader.onerror = () => {
            alert("Error al leer el archivo CSV.");
        };
        reader.readAsText(fileOrString);
    } else {
        processCSVText(fileOrString, "Espectro", onComplete, hasAnalyticalProperty);
    }
}

function processCSVText(
    rawText: string,
    filename: string,
    onComplete: (results: ParseResult) => void,
    hasAnalyticalProperty: boolean = true
) {
    const { cleanText, delimiter } = preprocessCSVText(rawText);

    Papa.parse(cleanText, {
        delimiter: delimiter,
        header: false,
        // Mantener todas las celdas como texto para preservar IDs de Columna A (números, ceros iniciales, letras, códigos)
        dynamicTyping: false,
        skipEmptyLines: 'greedy',
        complete: (results: { data: any[][] }) => {
            // Limpiar columnas vacías finales (comas sobrantes al final de líneas exportadas desde Excel)
            const rawRows = (results.data || []).filter(
                row => Array.isArray(row) && row.some(cell => String(cell ?? '').trim() !== '')
            );

            if (rawRows.length === 0) {
                alert("El archivo está vacío o no se pudo procesar.");
                return;
            }

            let effectiveMaxCols = 0;
            for (const row of rawRows) {
                let lastNonEmpty = row.length - 1;
                while (lastNonEmpty >= 0 && String(row[lastNonEmpty] ?? '').trim() === '') {
                    lastNonEmpty--;
                }
                if (lastNonEmpty + 1 > effectiveMaxCols) {
                    effectiveMaxCols = lastNonEmpty + 1;
                }
            }

            const data = rawRows.map(row => row.slice(0, effectiveMaxCols));

            // 1. Formato XY de 2 columnas (Wavelength/Wavenumber vs Absorbance/Intensity):
            // Solo aplica si el archivo realmente tiene <= 2 columnas de datos (nunca en matrices de 3+ columnas)
            const isTwoColumnLayout = effectiveMaxCols <= 2 && data.every(row => row.length <= 2);
            if (isTwoColumnLayout) {
                const xyPairs: { x: number; y: number }[] = [];
                for (let i = 0; i < data.length; i++) {
                    const row = data[i];
                    if (!row || row.length < 2) continue;
                    const x = toStrictNumber(row[0]);
                    const y = toStrictNumber(row[1]);
                    if (!isNaN(x) && !isNaN(y) && isFinite(x) && isFinite(y)) {
                        xyPairs.push({ x, y });
                    }
                }

                if (xyPairs.length >= 2) {
                    const wavelengths = xyPairs.map(p => p.x);
                    const values = xyPairs.map(p => p.y);
                    const sampleName = filename.replace(/\.[^/.]+$/, "");
                    const color = `hsl(210, 70%, 50%)`;

                    onComplete({
                        wavelengths: wavelengths,
                        samples: [{
                            id: sampleName,
                            values: values,
                            color: color,
                            active: true,
                            analyticalValue: 0
                        }],
                        analyticalProperty: "Absorbancia"
                    });
                    return;
                }
            }

            // 2. Formato matriz estándar (CSV multi-muestra con Columna A = IDs y múltiples columnas espectrales)
            if (data.length < 2 || data[0].length < 3) {
                alert("Formato de CSV inválido. Se requieren al menos 2 filas y 3 columnas para matrices de calibración, o un formato XY de 2 columnas para espectros individuales.");
                return;
            }

            const header = data[0];
            const numCols = header.length;

            // Verificar si el archivo trae columna final de propiedad analítica o si todas las columnas B..final son longitudes de onda
            let effectiveHasProp = hasAnalyticalProperty;
            if (effectiveHasProp && numCols >= 12) {
                const allAfterColAAreNumeric = header.slice(1).every(h => {
                    const n = toStrictNumber(h);
                    return !isNaN(n) && isFinite(n);
                });
                if (allAfterColAAreNumeric) {
                    const allHeaderWls = header.slice(1).map(toStrictNumber);
                    const nWls = allHeaderWls.length;
                    const prevStep = allHeaderWls[nWls - 2] - allHeaderWls[nWls - 3];
                    const lastStep = allHeaderWls[nWls - 1] - allHeaderWls[nWls - 2];
                    const lastWl = allHeaderWls[nWls - 1];
                    if (
                        Math.abs(prevStep) > 1e-6 &&
                        Math.sign(lastStep) === Math.sign(prevStep) &&
                        Math.abs(lastStep - prevStep) <= Math.abs(prevStep) * 0.05 &&
                        lastWl >= 300 &&
                        lastWl <= 15000
                    ) {
                        effectiveHasProp = false;
                    }
                }
            }

            const analyticalProperty = effectiveHasProp
                ? (String(header[numCols - 1] ?? '').trim() || "Propiedad")
                : "Propiedad";
            let wavelengths = effectiveHasProp
                ? header.slice(1, numCols - 1).map(toStrictNumber)
                : header.slice(1).map(toStrictNumber);
            let dataSliceStart = 1;
            
            if (wavelengths.some(isNaN)) {
                const dataPointsCount = effectiveHasProp ? numCols - 2 : numCols - 1;
                if (dataPointsCount === 3300) {
                    wavelengths = Array.from({ length: 3300 }, (_, i) => 850 + i * 0.5);
                } else if (dataPointsCount === 3301) {
                    wavelengths = Array.from({ length: 3301 }, (_, i) => 850 + i * 0.5);
                } else if (dataPointsCount === 3401) {
                    wavelengths = Array.from({ length: 3401 }, (_, i) => 800 + i * 0.5);
                } else if (dataPointsCount === 3400) {
                    wavelengths = Array.from({ length: 3400 }, (_, i) => 800 + i * 0.5);
                } else if (dataPointsCount === 825) {
                    wavelengths = Array.from({ length: 825 }, (_, i) => 850 + i * 2);
                } else if (dataPointsCount === 826) {
                    wavelengths = Array.from({ length: 826 }, (_, i) => 850 + i * 2);
                } else if (dataPointsCount === 700 || dataPointsCount === 701) {
                    wavelengths = Array.from({ length: dataPointsCount }, (_, i) => 1100 + i * 2);
                } else {
                    alert("Cabecera de longitudes de onda contiene valores no numéricos.");
                    return;
                }
            } else if (wavelengths.length >= 10 && wavelengths[0] < 100) {
                // Si la primera fila eran lecturas espectrales (absorbancia < 100) y no longitudes de onda
                if (wavelengths.length === 3300) {
                    wavelengths = Array.from({ length: 3300 }, (_, i) => 850 + i * 0.5);
                    dataSliceStart = 0; // La fila 0 es también una muestra
                } else if (wavelengths.length === 3301) {
                    wavelengths = Array.from({ length: 3301 }, (_, i) => 850 + i * 0.5);
                    dataSliceStart = 0;
                }
            }

            const totalDataRows = Math.max(1, data.length - dataSliceStart);
            const samplesData: Sample[] = data.slice(dataSliceStart).map((row, index): Sample | null => {
                // Columna A: conservar exactamente como texto (números, ceros iniciales, letras o códigos)
                const rawId = row[0] !== undefined && row[0] !== null
                    ? String(row[0]).replace(/^\uFEFF/, '').trim()
                    : '';
                const id = rawId !== '' ? rawId : `Muestra_${index + 1}`;
                
                let analyticalValue = 0;
                let values: number[] = [];

                if (effectiveHasProp) {
                    if (row.length !== numCols) {
                        console.warn(`Fila ${index + 2} ignorada por tener un número incorrecto de columnas.`);
                        return null;
                    }
                    analyticalValue = toStrictNumber(row[numCols - 1]);
                    if (isNaN(analyticalValue)) {
                        console.warn(`Fila ${index + 2} (ID: ${id}) ignorada: el valor de la propiedad no es numérico.`);
                        return null;
                    }
                    values = row.slice(1, numCols - 1).map(toStrictNumber);
                } else {
                    values = row.slice(1).map(toStrictNumber);
                }

                if (values.length !== wavelengths.length || values.some(v => isNaN(v))) {
                    console.warn(`Fila ${index + 2} (ID: ${id}) ignorada: el espectro contiene valores no numéricos o incompletos.`);
                    return null;
                }
                
                const color = `hsl(${(index * 360 / totalDataRows) % 360}, 70%, 50%)`;

                return {
                    id,
                    values,
                    color,
                    active: true,
                    analyticalValue,
                };
            }).filter((s): s is Sample => s !== null);

            if (samplesData.length === 0) {
                alert("No se encontraron filas válidas en el archivo CSV. Verifique el formato de columnas y valores numéricos.");
                return;
            }

            onComplete({ wavelengths, samples: samplesData, analyticalProperty });
        },
        error: (error: Error) => {
            alert(`Error al parsear el CSV: ${error.message}`);
        }
    });
}

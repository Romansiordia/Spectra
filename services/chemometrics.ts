
import {
    PreprocessingStep,
    Sample,
    ModelResults,
    OptimizationResult,
    PcaScorePoint,
    PcaAnalysisModel,
    RobpcaSampleType,
    SpectralDiagnostic,
    RecommendedCombination,
    RedundancyMode,
    RedundancyAnalysisResult,
    RedundancySampleItem
} from '../types';
import { Matrix, inverse, solve } from 'ml-matrix';

// ===============================================
// PRE-PROCESAMIENTO
// ===============================================

function savitzkyGolay(data: number[], options: { windowSize: number; polynomial: number; derivative?: number }): number[] {
    let { windowSize, polynomial, derivative = 0 } = options;
    
    // Asegurar que la ventana sea impar
    if (windowSize % 2 === 0) windowSize += 1;
    
    if (windowSize < 3 || polynomial >= windowSize || derivative > polynomial) {
        return data;
    }

    const halfWindow = Math.floor(windowSize / 2);

    try {
        let A = new Matrix(windowSize, polynomial + 1);
        for (let i = 0; i < windowSize; i++) {
            for (let j = 0; j <= polynomial; j++) {
                A.set(i, j, Math.pow(i - halfWindow, j));
            }
        }
        
        // Resolver (A^T * A) * C = A^T
        const At = A.transpose();
        const AtA = At.mmul(A);
        const C = solve(AtA, At);

        const fact = (n: number) => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
        const sgCoefficients = C.getRow(derivative).map((v: number) => v * fact(derivative));
        const reversedCoeffs = sgCoefficients.slice().reverse();
        
        const result = new Array(data.length);
        // Calcular puntos interiores con convolución S-G
        for (let i = halfWindow; i < data.length - halfWindow; i++) {
            let convSum = 0;
            for (let j = 0; j < windowSize; j++) {
                convSum += data[i - halfWindow + j] * reversedCoeffs[j];
            }
            result[i] = convSum;
        }
        // Extensión de bordes limpia:
        // Para derivadas (derivative > 0), extender el valor de derivada del borde para no inyectar
        // la absorbancia cruda (1000x más grande) que arruinaría la escala vertical.
        const firstValid = result[halfWindow];
        const lastValid = result[data.length - halfWindow - 1];
        for (let i = 0; i < halfWindow; i++) {
            result[i] = derivative === 0 ? data[i] : firstValid;
        }
        for (let i = data.length - halfWindow; i < data.length; i++) {
            result[i] = derivative === 0 ? data[i] : lastValid;
        }
        return result;
    } catch (e) {
        console.error("Error S-G:", e);
        return data;
    }
}

/**
 * Tratamiento Matemático de Derivada y Suavizado WinISI (Shenk & Westerhaus, 1991)
 * Notación clásica: (D, G, S1, S2)
 * - D: Orden de la derivada (1 = 1ª derivada, 2 = 2ª derivada, 0 = sin derivada)
 * - G: Gap o intervalo de salto en puntos
 * - S1: Ancho de ventana del 1er suavizado móvil (boxcar smooth)
 * - S2: Ancho de ventana del 2º suavizado móvil (1 = sin suavizado secundario)
 */
export function winisiDerivative(
    data: number[],
    params: {
        derivative?: number;
        gap?: number;
        smooth1?: number;
        smooth2?: number;
    }
): number[] {
    const n = data.length;
    if (n < 5) return [...data];

    const D = Math.max(0, Math.min(2, Math.round(params.derivative ?? 1)));
    const G = Math.max(1, Math.round(params.gap ?? 4));
    const S1 = Math.max(1, Math.round(params.smooth1 ?? 4));
    const S2 = Math.max(1, Math.round(params.smooth2 ?? 1));

    // Función auxiliar para promedio móvil con extensión de bordes
    const movingAverage = (arr: number[], windowSize: number): number[] => {
        if (windowSize <= 1) return [...arr];
        const half = Math.floor(windowSize / 2);
        const isEven = windowSize % 2 === 0;
        const res = new Array(n);

        for (let i = 0; i < n; i++) {
            let sum = 0;
            for (let k = -half; k < half + (isEven ? 0 : 1); k++) {
                const idx = Math.max(0, Math.min(n - 1, i + k));
                sum += arr[idx];
            }
            res[i] = sum / windowSize;
        }
        return res;
    };

    // Paso 1: Primer suavizado (S1)
    const s1Spectrum = movingAverage(data, S1);

    // Paso 2: Derivada por Gap (D, G)
    let derivSpectrum = new Array(n);
    const halfG = Math.max(1, Math.floor(G / 2));

    if (D === 1) {
        // 1ª Derivada: Diferencia de salto G balanceado (centrada con semiancho halfG)
        for (let i = 0; i < n; i++) {
            const rightIdx = Math.min(n - 1, i + halfG);
            const leftIdx = Math.max(0, i - halfG);
            derivSpectrum[i] = s1Spectrum[rightIdx] - s1Spectrum[leftIdx];
        }
    } else if (D === 2) {
        // 2ª Derivada: Diferencia balanceada con el mismo semiancho simétrico halfG
        // d2 = (y[i+halfG] - y[i]) - (y[i] - y[i-halfG]) = y[i+halfG] - 2*y[i] + y[i-halfG]
        for (let i = 0; i < n; i++) {
            const rightIdx = Math.min(n - 1, i + halfG);
            const leftIdx = Math.max(0, i - halfG);
            derivSpectrum[i] = s1Spectrum[rightIdx] - 2 * s1Spectrum[i] + s1Spectrum[leftIdx];
        }
    } else {
        // D === 0: Sin derivada
        derivSpectrum = s1Spectrum;
    }

    // Paso 3: Segundo suavizado (S2)
    if (S2 > 1) {
        return movingAverage(derivSpectrum, S2);
    }
    return derivSpectrum;
}

export function applyPreprocessingLogic(inputSpectrum: number[], steps: PreprocessingStep[], referenceSpectrum?: number[]): number[] {
    let processedSpectrum = [...inputSpectrum];
    
    steps.forEach(step => {
        const n = processedSpectrum.length;
        if (n === 0) return;

        switch (step.method) {
            case 'snv': {
                const mean = processedSpectrum.reduce((a, b) => a + b, 0) / n;
                const stdDev = Math.sqrt(processedSpectrum.map(x => Math.pow(x - mean, 2)).reduce((a, b) => a + b, 0) / (n - 1));
                if (stdDev > 0) processedSpectrum = processedSpectrum.map(x => (x - mean) / stdDev);
                break;
            }
            case 'msc': {
                if (!referenceSpectrum || referenceSpectrum.length !== n) break;
                
                // Regresión lineal: processedSpectrum = a + b * referenceSpectrum
                let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
                for (let i = 0; i < n; i++) {
                    sumX += referenceSpectrum[i];
                    sumY += processedSpectrum[i];
                    sumXY += referenceSpectrum[i] * processedSpectrum[i];
                    sumX2 += referenceSpectrum[i] * referenceSpectrum[i];
                }
                
                const b = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
                const a = (sumY - b * sumX) / n;
                
                if (Math.abs(b) > 1e-10) {
                    processedSpectrum = processedSpectrum.map(y => (y - a) / b);
                }
                break;
            }
            case 'savgol': { 
                const { derivative = 1, windowSize = 5, polynomialOrder = 2 } = step.params;
                processedSpectrum = savitzkyGolay(processedSpectrum, { windowSize: parseInt(String(windowSize)), polynomial: parseInt(String(polynomialOrder)), derivative: parseInt(String(derivative)) });
                break;
            }
            case 'savgol1': {
                const { windowSize = 11, polynomialOrder = 2 } = step.params;
                processedSpectrum = savitzkyGolay(processedSpectrum, { windowSize: parseInt(String(windowSize)), polynomial: parseInt(String(polynomialOrder)), derivative: 1 });
                break;
            }
            case 'savgol2': {
                const { windowSize = 11, polynomialOrder = 2 } = step.params;
                processedSpectrum = savitzkyGolay(processedSpectrum, { windowSize: parseInt(String(windowSize)), polynomial: parseInt(String(polynomialOrder)), derivative: 2 });
                break;
            }
            case 'savgolsmooth': {
                const { windowSize = 11, polynomialOrder = 2 } = step.params;
                processedSpectrum = savitzkyGolay(processedSpectrum, { windowSize: parseInt(String(windowSize)), polynomial: parseInt(String(polynomialOrder)), derivative: 0 });
                break;
            }
            case 'winisi2441': {
                processedSpectrum = winisiDerivative(processedSpectrum, { derivative: 2, gap: 4, smooth1: 4, smooth2: 1 });
                break;
            }
            case 'winisi1441': {
                processedSpectrum = winisiDerivative(processedSpectrum, { derivative: 1, gap: 4, smooth1: 4, smooth2: 1 });
                break;
            }
            case 'winisi1881': {
                processedSpectrum = winisiDerivative(processedSpectrum, { derivative: 1, gap: 8, smooth1: 8, smooth2: 1 });
                break;
            }
            case 'winisi2861': {
                processedSpectrum = winisiDerivative(processedSpectrum, { derivative: 2, gap: 8, smooth1: 6, smooth2: 1 });
                break;
            }
            case 'winisi_custom': {
                const { derivative = 2, gap = 4, smooth1 = 4, smooth2 = 1 } = step.params || {};
                processedSpectrum = winisiDerivative(processedSpectrum, {
                    derivative: parseInt(String(derivative)),
                    gap: parseInt(String(gap)),
                    smooth1: parseInt(String(smooth1)),
                    smooth2: parseInt(String(smooth2)),
                });
                break;
            }
            case 'detrend': {
                 if (n < 2) break;
                 const x = Array.from({length: n}, (_, i) => i);
                 const sumX = x.reduce((a, b) => a + b, 0);
                 const sumY = processedSpectrum.reduce((a, b) => a + b, 0);
                 const sumXY = x.map((xi, i) => xi * processedSpectrum[i]).reduce((a, b) => a + b, 0);
                 const sumX2 = x.map(xi => xi * xi).reduce((a, b) => a + b, 0);
                 const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
                 const intercept = (sumY - slope * sumX) / n;
                 if(!isNaN(slope) && !isNaN(intercept)) processedSpectrum = processedSpectrum.map((y, i) => y - (slope * i + intercept));
                 break;
            }
        }
    });
    return processedSpectrum;
}

// ===============================================
// MÓDULO PLS (SIMPLS Algorithm)
// ===============================================

interface PlsModel {
    coefficients: number[];
    intercept: number;
    xMean: number[];
    yMean: number;
    // Para detección de outliers en predicción (H-Distance / GH)
    W: number[][]; // Pesos de carga (M x A)
    T_inv_var: number[]; // 1 / (T_a^T * T_a) para cada componente
}

function trainPLS(X: Matrix, Y: Matrix, nComponents: number): PlsModel {
    const N = X.rows;
    const M = X.columns;
    const A = Math.min(nComponents, N - 1, M);

    const xMeanVec = X.mean('column');
    const yMeanVal = Y.mean();
    
    const X0 = X.clone();
    for(let i=0; i<N; i++) {
        for(let j=0; j<M; j++) {
            X0.set(i, j, X0.get(i, j) - xMeanVec[j]);
        }
    }

    const y0 = Y.clone();
    for(let i=0; i<N; i++) {
        y0.set(i, 0, y0.get(i, 0) - yMeanVal);
    }

    let S = X0.transpose().mmul(y0);
    const P = new Matrix(M, A);
    const W = new Matrix(M, A);
    let Vi = new Matrix(M, A);

    for (let a = 0; a < A; a++) {
        let r = S.getColumnVector(0); 
        let t = X0.mmul(r);
        let t_norm = t.norm('frobenius');
        if (t_norm < 1e-12) t_norm = 1;
        t.div(t_norm);
        r.div(t_norm); 
        
        let p = X0.transpose().mmul(t);
        let v = p.clone();
        if (a > 0) {
            for (let j = 0; j < a; j++) {
                const vj = Vi.getColumnVector(j);
                const projection = vj.transpose().mmul(p).get(0,0);
                v = v.sub(vj.mul(projection));
            }
        }
        
        let v_norm = v.norm('frobenius');
        if (v_norm < 1e-12) v_norm = 1;
        v.div(v_norm);
        
        for(let row=0; row<M; row++) {
            W.set(row, a, r.get(row, 0));
            P.set(row, a, p.get(row, 0));
            Vi.set(row, a, v.get(row, 0));
        }

        const v_t_S = v.transpose().mmul(S).get(0,0);
        S = S.sub(v.mul(v_t_S));
    }

    const T_final = X0.mmul(W);
    const TT = T_final.transpose().mmul(T_final);
    
    // Almacenar inversas de varianzas de scores para Mahalanobis (H-distance)
    const T_inv_var = new Array(A);
    for(let i=0; i<A; i++) {
        const val = TT.get(i,i);
        T_inv_var[i] = val > 1e-12 ? 1.0 / val : 0;
    }

    // Ridge Regularization para evitar singularidad en el cálculo de B
    for(let i=0; i<A; i++) TT.set(i,i, TT.get(i,i) + 1e-8);
    
    const TY = T_final.transpose().mmul(y0);
    const C = inverse(TT).mmul(TY);
    const B_centered = W.mmul(C);
    const coefficients = B_centered.getColumn(0);
    
    let xMeanDotB = 0;
    for(let i=0; i<M; i++) xMeanDotB += xMeanVec[i] * coefficients[i];
    const intercept = yMeanVal - xMeanDotB;

    return { 
        coefficients, 
        intercept, 
        xMean: xMeanVec, 
        yMean: yMeanVal,
        W: W.to2DArray(),
        T_inv_var: T_inv_var
    };
}

export function predictPLS(model: any, spectrum: number[]): { prediction: number; gh: number } {
    // 1. Predicción cuantitativa (Siempre disponible)
    let prediction = model.plsIntercept || model.intercept || 0;
    const coeffs = model.coefficients || [];
    for (let i = 0; i < Math.min(spectrum.length, coeffs.length); i++) {
        prediction += spectrum[i] * coeffs[i];
    }

    // 2. Cálculo de GH (Solo si el modelo tiene la metadata necesaria)
    let gh = 0;
    if (model.xMean && model.W && model.T_inv_var) {
        try {
            const M = model.xMean.length;
            const xc = new Array(M);
            for(let i=0; i<M; i++) {
                xc[i] = (spectrum[i] || 0) - model.xMean[i];
            }

            let hDist = 0;
            const numComponents = model.T_inv_var.length;
            
            for (let a = 0; a < numComponents; a++) {
                let ta = 0;
                for (let i = 0; i < M; i++) {
                    ta += xc[i] * model.W[i][a];
                }
                hDist += (ta * ta) * model.T_inv_var[a];
            }

            // Normalización GH
            gh = Math.sqrt(hDist * (numComponents || 1) * 10); 
        } catch (e) {
            console.warn("Error calculando GH:", e);
            gh = 0;
        }
    }

    return { 
        prediction: isFinite(prediction) ? prediction : 0, 
        gh: isFinite(gh) ? gh : 0 
    };
}

function calculateStats(actual: number[], predicted: number[]) {
    const N = actual.length;
    let sumErrSq = 0;
    let sumY = 0;
    let sumY2 = 0;
    let sumPred = 0;
    let sumPred2 = 0;
    let sumYPred = 0;

    for (let i = 0; i < N; i++) {
        const p = isFinite(predicted[i]) ? predicted[i] : 0;
        const err = actual[i] - p;
        sumErrSq += err * err;
        sumY += actual[i];
        sumY2 += actual[i] * actual[i];
        sumPred += p;
        sumPred2 += p * p;
        sumYPred += actual[i] * p;
    }

    const rmse = Math.sqrt(sumErrSq / N);
    const num = N * sumYPred - sumY * sumPred;
    const den = Math.sqrt((N * sumY2 - sumY * sumY) * (N * sumPred2 - sumPred * sumPred));
    const r = (den === 0 || isNaN(den)) ? 0 : num / den;
    const slope = (N * sumY2 - sumY * sumY === 0) ? 1 : (N * sumYPred - sumY * sumPred) / (N * sumY2 - sumY * sumY);
    const offset = (sumPred - slope * sumY) / N;

    const sumDiff = actual.reduce((sum, act, i) => sum + (predicted[i] - act), 0);
    const bias = sumDiff / N;

    return { 
        r: isFinite(r) ? r : 0, 
        r2: isFinite(r*r) ? r*r : 0, 
        rmse: isFinite(rmse) ? rmse : 0, 
        slope: isFinite(slope) ? slope : 1, 
        offset: isFinite(offset) ? offset : 0,
        bias: isFinite(bias) ? bias : 0
    };
}

export function runPlsOptimization(
    activeSamples: Sample[],
    preprocessingSteps: PreprocessingStep[],
    maxComponents: number = 15
): OptimizationResult[] {
    const results: OptimizationResult[] = [];
    const N = activeSamples.length;
    // Para optimización y CV estable, limitamos a N-2
    const limit = Math.min(maxComponents, N - 2);

    for (let k = 1; k <= limit; k++) {
        try {
            const result = runPlsAnalysis(activeSamples, preprocessingSteps, k);
            results.push({
                components: k,
                sec: result.model.sec,
                secv: result.model.secv
            });
        } catch (e) {
            console.warn(`Error optimizando con ${k} componentes:`, e);
            break;
        }
    }
    return results;
}

export interface KennardStoneSplitResult {
    trainSamples: Sample[];
    testSamples: Sample[];
}

export function kennardStoneSplit(
    samples: Sample[],
    trainRatio: number = 0.75,
    preprocessingSteps: PreprocessingStep[] = []
): KennardStoneSplitResult {
    const activeSamples = samples.filter(s => s.active);
    const n = activeSamples.length;
    if (n < 4) {
        return { trainSamples: samples, testSamples: [] };
    }

    const k = Math.max(2, Math.min(n - 1, Math.round(n * trainRatio)));
    let vectors = activeSamples.map(s => s.values);
    if (preprocessingSteps.length > 0) {
        let referenceSpectrum: number[] | undefined = undefined;
        if (preprocessingSteps.some(step => step.method === 'msc')) {
            const nPoints = vectors[0].length;
            referenceSpectrum = new Array(nPoints).fill(0);
            vectors.forEach(v => {
                v.forEach((val, idx) => { referenceSpectrum![idx] += val; });
            });
            referenceSpectrum = referenceSpectrum.map(val => val / n);
        }
        vectors = vectors.map(v => applyPreprocessingLogic(v, preprocessingSteps, referenceSpectrum));
    }
    const dim = vectors[0].length;

    const distMatrix: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            let sumSq = 0;
            for (let d = 0; d < dim; d++) {
                const diff = vectors[i][d] - vectors[j][d];
                sumSq += diff * diff;
            }
            const dist = Math.sqrt(sumSq);
            distMatrix[i][j] = dist;
            distMatrix[j][i] = dist;
        }
    }

    let maxDist = -1;
    let idx1 = 0;
    let idx2 = 1;
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            if (distMatrix[i][j] > maxDist) {
                maxDist = distMatrix[i][j];
                idx1 = i;
                idx2 = j;
            }
        }
    }

    const trainIndices = new Set<number>([idx1, idx2]);
    const remainingIndices = new Set<number>();
    for (let i = 0; i < n; i++) {
        if (i !== idx1 && i !== idx2) {
            remainingIndices.add(i);
        }
    }

    while (trainIndices.size < k && remainingIndices.size > 0) {
        let maxMinDist = -1;
        let selectedCandidate = -1;

        for (const r of remainingIndices) {
            let minDistToTrain = Infinity;
            for (const t of trainIndices) {
                const d = distMatrix[r][t];
                if (d < minDistToTrain) {
                    minDistToTrain = d;
                }
            }
            if (minDistToTrain > maxMinDist) {
                maxMinDist = minDistToTrain;
                selectedCandidate = r;
            }
        }

        if (selectedCandidate !== -1) {
            trainIndices.add(selectedCandidate);
            remainingIndices.delete(selectedCandidate);
        } else {
            break;
        }
    }

    const trainSamples: Sample[] = [];
    const testSamples: Sample[] = [];

    activeSamples.forEach((s, idx) => {
        if (trainIndices.has(idx)) {
            trainSamples.push(s);
        } else {
            testSamples.push(s);
        }
    });

    return { trainSamples, testSamples };
}

export function runPlsAnalysis(
    activeSamples: Sample[],
    preprocessingSteps: PreprocessingStep[],
    nComponents: number,
    useKennardStone: boolean = false,
    trainRatio: number = 0.75
): ModelResults {
    let samplesToUse = activeSamples;
    let testSplitSamples: Sample[] = [];

    if (useKennardStone && activeSamples.length >= 5) {
        const split = kennardStoneSplit(activeSamples, trainRatio, preprocessingSteps);
        samplesToUse = split.trainSamples;
        testSplitSamples = split.testSamples;
    }

    const N = samplesToUse.length;
    if (N === 0) throw new Error("No hay muestras activas para entrenamiento.");

    // Calcular espectro de referencia (media) para MSC si es necesario
    let referenceSpectrum: number[] | undefined = undefined;
    const hasMsc = preprocessingSteps.some(s => s.method === 'msc');
    if (hasMsc) {
        const nPoints = samplesToUse[0].values.length;
        referenceSpectrum = new Array(nPoints).fill(0);
        samplesToUse.forEach(s => {
            s.values.forEach((v, i) => referenceSpectrum![i] += v);
        });
        referenceSpectrum = referenceSpectrum.map(v => v / N);
    }

    const Y_raw = samplesToUse.map(s => s.analyticalValue);
    const X_raw_array = samplesToUse.map(s => applyPreprocessingLogic(s.values, preprocessingSteps, referenceSpectrum));
    
    const M = X_raw_array[0].length;
    
    // safeNComponents para el modelo de calibración
    const safeNComponents = Math.min(nComponents, N - 1);
    if (safeNComponents < 1) throw new Error("Se necesitan al menos 3 muestras de entrenamiento para un cálculo estable.");
    
    const X_matrix = new Matrix(X_raw_array);
    const Y_matrix = new Matrix(Y_raw.map(v => [v]));

    const calModel = trainPLS(X_matrix, Y_matrix, safeNComponents);
    const calPredictionsData = X_raw_array.map(spec => predictPLS(calModel, spec));
    const calPredictions = calPredictionsData.map(p => p.prediction);
    const statsCal = calculateStats(Y_raw, calPredictions);

    // Validación Externa si se usó Kennard-Stone
    let testSetMetrics: any = undefined;
    if (testSplitSamples.length > 0) {
        const yTestRaw = testSplitSamples.map(s => s.analyticalValue);
        const xTestRawArray = testSplitSamples.map(s => applyPreprocessingLogic(s.values, preprocessingSteps, referenceSpectrum));
        const testPreds = xTestRawArray.map(spec => predictPLS(calModel, spec).prediction);
        const testStats = calculateStats(yTestRaw, testPreds);
        testSetMetrics = {
            ids: testSplitSamples.map(s => s.id),
            actual: yTestRaw,
            predicted: testPreds,
            r2: testStats.r2,
            sep: testStats.rmse,
            bias: testStats.bias || 0
        };
    }

    // Para validación cruzada, usamos un componente menos si es crítico
    const cvComponents = Math.min(safeNComponents, N - 2);
    const finalCvComponents = Math.max(1, cvComponents);

    const cvPredictions = new Array(N);
    for (let i = 0; i < N; i++) {
        try {
            const X_cv_indices = [];
            const Y_cv_data = [];
            for (let j = 0; j < N; j++) {
                if (i !== j) {
                    X_cv_indices.push(j);
                    Y_cv_data.push([Y_raw[j]]);
                }
            }
            const X_cv = X_matrix.selection(X_cv_indices, Array.from({length: M}, (_, k) => k));
            const Y_cv = new Matrix(Y_cv_data);
            const cvModel = trainPLS(X_cv, Y_cv, finalCvComponents);
            const cvRes = predictPLS(cvModel, X_raw_array[i]);
            cvPredictions[i] = cvRes.prediction;
        } catch (e) {
            cvPredictions[i] = calPredictions[i]; // Fallback
        }
    }
    
    const statsCV = calculateStats(Y_raw, cvPredictions);
    const yMean = Y_raw.reduce((a, b) => a + b, 0) / N;
    const press = Y_raw.reduce((sum, actual, i) => sum + Math.pow(actual - cvPredictions[i], 2), 0);
    const ssy = Y_raw.reduce((sum, actual) => sum + Math.pow(actual - yMean, 2), 0);
    const q2 = ssy > 1e-9 ? 1 - (press / ssy) : 0;

    const residuals = Y_raw.map((y, i) => y - calPredictions[i]);
    const mahalanobisDistances = samplesToUse.map((s, i) => {
        const dist = calPredictionsData[i].gh; 
        return { id: s.id, distance: isFinite(dist) ? dist : 0, isOutlier: dist > 3.5 };
    });

    return {
        modelType: 'PLS',
        nComponents: safeNComponents,
        model: {
            r: statsCal.r,
            r2: statsCal.r2,
            q2: isFinite(q2) ? q2 : 0,
            sec: statsCal.rmse,
            secv: statsCV.rmse,
            slope: statsCal.slope,
            offset: statsCal.offset,
            plsIntercept: calModel.intercept,
            correlation: {
                actual: Y_raw,
                predicted: calPredictions,
                predictedCV: cvPredictions
            },
            residuals: samplesToUse.map((s, i) => ({
                id: s.id,
                actual: Y_raw[i],
                predicted: calPredictions[i],
                residual: residuals[i],
                gh: calPredictionsData[i].gh
            })),
            coefficients: calModel.coefficients,
            processedSpectra: X_raw_array,
            referenceSpectrum: referenceSpectrum,
            xMean: calModel.xMean,
            W: calModel.W,
            T_inv_var: calModel.T_inv_var,
            testSet: testSetMetrics
        },
        mahalanobis: {
            distances: mahalanobisDistances,
            outlierIds: mahalanobisDistances.filter(d => d.isOutlier).map(d => d.id)
        }
    };
}

// ===============================================
// ALGORITMOS AVANZADOS: ROBPCA (HUBERT) & LOCAL OUTLIER FACTOR (LOF)
// ===============================================

function calculateMedian(arr: number[]): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function calculateMad(arr: number[], med?: number): number {
    const m = med !== undefined ? med : calculateMedian(arr);
    const deviations = arr.map(x => Math.abs(x - m));
    return calculateMedian(deviations) * 1.4826;
}

/**
 * Local Outlier Factor (LOF) sobre el espacio de Scores de PCA.
 * Compara la densidad local de un espectro respecto a sus vecinos k más cercanos.
 */
export function computeLocalOutlierFactor(
    scores: number[][],
    kNeighbors?: number
): { lofScores: number[]; threshold: number; isOutlier: boolean[] } {
    const N = scores.length;
    if (N < 4) {
        return {
            lofScores: new Array(N).fill(1.0),
            threshold: 1.4,
            isOutlier: new Array(N).fill(false)
        };
    }

    const A = scores[0].length;
    // k adaptativo: entre 3 y 20, típicamente ~N/4
    const k = Math.min(20, Math.max(3, kNeighbors || Math.floor(N / 4)));

    // 1. Matriz de distancias euclidianas entre todos los pares de scores
    const distMatrix: number[][] = Array.from({ length: N }, () => new Array(N).fill(0));
    for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
            let sumSq = 0;
            for (let a = 0; a < A; a++) {
                const diff = scores[i][a] - scores[j][a];
                sumSq += diff * diff;
            }
            const dist = Math.sqrt(sumSq);
            distMatrix[i][j] = dist;
            distMatrix[j][i] = dist;
        }
    }

    // 2. k-distancia de cada punto p y su vecindario N_k(p)
    const kDistances = new Array(N).fill(0);
    const neighborhoods: number[][] = [];

    for (let i = 0; i < N; i++) {
        const neighborsWithDist: { idx: number; dist: number }[] = [];
        for (let j = 0; j < N; j++) {
            if (i !== j) {
                neighborsWithDist.push({ idx: j, dist: distMatrix[i][j] });
            }
        }
        neighborsWithDist.sort((a, b) => a.dist - b.dist);

        const kIndex = Math.min(k - 1, neighborsWithDist.length - 1);
        const kDist = neighborsWithDist[kIndex]?.dist || 1e-6;
        kDistances[i] = kDist;

        // Todos los vecinos cuya distancia <= k-distancia
        const nbrs = neighborsWithDist
            .filter(n => n.dist <= kDist + 1e-9)
            .map(n => n.idx);
        neighborhoods.push(nbrs.length > 0 ? nbrs : [neighborsWithDist[0]?.idx || 0]);
    }

    // 3. Local Reachability Density (lrd) de cada punto
    const lrd = new Array(N).fill(0);
    for (let i = 0; i < N; i++) {
        const nbrs = neighborhoods[i];
        let sumReachDist = 0;
        for (const o of nbrs) {
            const reachDist = Math.max(kDistances[o], distMatrix[i][o]);
            sumReachDist += reachDist;
        }
        lrd[i] = nbrs.length / (sumReachDist > 1e-9 ? sumReachDist : 1e-9);
    }

    // 4. Local Outlier Factor (LOF)
    const lofScores = new Array(N).fill(1.0);
    for (let i = 0; i < N; i++) {
        const nbrs = neighborhoods[i];
        let sumRatio = 0;
        for (const o of nbrs) {
            sumRatio += lrd[o] / (lrd[i] > 1e-9 ? lrd[i] : 1e-9);
        }
        const val = sumRatio / (nbrs.length > 0 ? nbrs.length : 1);
        lofScores[i] = isFinite(val) ? Math.max(0, val) : 1.0;
    }

    // 5. Umbral de corte de LOF adaptativo (típicamente > 1.35 - 1.5)
    const medianLof = calculateMedian(lofScores);
    const madLof = calculateMad(lofScores, medianLof);
    const adaptiveThreshold = Math.max(1.35, medianLof + 2.5 * madLof);
    const threshold = Number(Math.min(adaptiveThreshold, 2.0).toFixed(2));

    const isOutlier = lofScores.map(score => score > threshold);

    return { lofScores, threshold, isOutlier };
}

/**
 * ROBPCA (Robust PCA - Hubert & Verboven Diagnostic).
 * Separa anomalías de apalancamiento (Score Distance - SD) de errores físicos (Orthogonal Distance - OD).
 */
export function computeRobpcaMetrics(
    scores: number[][],
    orthogonalDistances: number[]
): {
    sdValues: number[];
    odValues: number[];
    cutoffSD: number;
    cutoffOD: number;
    types: RobpcaSampleType[];
    isOutlier: boolean[];
} {
    const N = scores.length;
    const A = scores[0]?.length || 1;

    // Chi-cuadrado para cutoff SD al 97.5%
    const chi2_975_table: { [key: number]: number } = {
        1: 5.024,
        2: 7.378,
        3: 9.348,
        4: 11.143,
        5: 12.833
    };
    const chi2Val = chi2_975_table[A] || (A + 2.5 * Math.sqrt(2 * A));
    const cutoffSD = Math.sqrt(chi2Val);

    // 1. Estimación Robusta de Centro y Dispersión (Inmune a atípicos mediante FastMCD / pesos robustos)
    const medians: number[] = [];
    const mads: number[] = [];
    for (let a = 0; a < A; a++) {
        const col = scores.map(row => row[a]);
        const med = calculateMedian(col);
        const md = Math.max(1e-6, calculateMad(col, med));
        medians.push(med);
        mads.push(md);
    }

    // Distancias preliminares robustas por coordenada
    const initialDistances = scores.map(row => {
        let sumSq = 0;
        for (let a = 0; a < A; a++) {
            const z = (row[a] - medians[a]) / mads[a];
            sumSq += z * z;
        }
        return Math.sqrt(sumSq);
    });

    // Ponderación: 75% más central retiene peso 1, extremos 0
    const sortedDists = [...initialDistances].sort((a, b) => a - b);
    const h = Math.max(3, Math.floor(0.75 * N));
    const rawCutoff = sortedDists[h - 1] || cutoffSD;

    // Centroide robusto ponderado
    const robustWeights = initialDistances.map(d => (d <= rawCutoff ? 1 : 0));
    const sumW = robustWeights.reduce((a, b) => a + b, 0) || 1;

    const robustMean = new Array(A).fill(0);
    for (let i = 0; i < N; i++) {
        if (robustWeights[i]) {
            for (let a = 0; a < A; a++) {
                robustMean[a] += scores[i][a];
            }
        }
    }
    for (let a = 0; a < A; a++) robustMean[a] /= sumW;

    // Varianza robusta de cada componente
    const robustVar = new Array(A).fill(0);
    for (let i = 0; i < N; i++) {
        if (robustWeights[i]) {
            for (let a = 0; a < A; a++) {
                const diff = scores[i][a] - robustMean[a];
                robustVar[a] += diff * diff;
            }
        }
    }
    for (let a = 0; a < A; a++) {
        robustVar[a] = Math.max(1e-6, robustVar[a] / (sumW > 1 ? sumW - 1 : 1));
    }

    // 2. Score Distance Robusta (SD)
    const sdValues = scores.map(row => {
        let sumSq = 0;
        for (let a = 0; a < A; a++) {
            const diff = row[a] - robustMean[a];
            sumSq += (diff * diff) / robustVar[a];
        }
        return Math.sqrt(sumSq);
    });

    // 3. Cutoff para Orthogonal Distance (OD) usando transformación Wilson-Hilferty
    const odValues = [...orthogonalDistances];
    const odPowered = odValues.map(od => Math.pow(Math.max(1e-9, od), 2 / 3));
    const odMed = calculateMedian(odPowered);
    const odMad = Math.max(1e-6, calculateMad(odPowered, odMed));

    const z975 = 1.96;
    const cutoffPower = odMed + z975 * odMad;
    const cutoffOD = cutoffPower > 0 ? Math.pow(cutoffPower, 1.5) : Math.max(1e-4, calculateMedian(odValues) * 2.5);

    // 4. Clasificación en los 4 Cuadrantes de Hubert
    const types: RobpcaSampleType[] = [];
    const isOutlier: boolean[] = [];

    for (let i = 0; i < N; i++) {
        const isHighSD = sdValues[i] > cutoffSD;
        const isHighOD = odValues[i] > cutoffOD;

        let type: RobpcaSampleType = 'regular';
        if (!isHighSD && !isHighOD) {
            type = 'regular';
        } else if (isHighSD && !isHighOD) {
            type = 'good_leverage'; // Extremo químico válido. ¡NO eliminar!
        } else if (!isHighSD && isHighOD) {
            type = 'orthogonal'; // Outlier ortogonal (falla espectral física)
        } else {
            type = 'bad_leverage'; // Apalancamiento malo (química y físicamente anómalo)
        }

        types.push(type);
        isOutlier.push(type === 'bad_leverage' || type === 'orthogonal');
    }

    return {
        sdValues,
        odValues,
        cutoffSD,
        cutoffOD,
        types,
        isOutlier
    };
}

// ===============================================
// MÓDULO DE ANÁLISIS EXPLORATORIO (PCA) Y DETECCIÓN DE OUTLIERS
// ===============================================

export interface PcaScore {
    id: string | number;
    pc1: number;
    pc2: number;
    color: string;
    label: string;
}

export function runComprehensivePca(
    samples: Sample[],
    preprocessingSteps: PreprocessingStep[] = [],
    nComponents: number = 3
): PcaAnalysisModel | null {
    if (samples.length < 3) return null;

    // 1. Preprocesamiento opcional sobre los espectros para el análisis
    let referenceSpectrum: number[] | undefined = undefined;
    const hasMsc = preprocessingSteps.some(s => s.method === 'msc');
    if (hasMsc) {
        const nPoints = samples[0].values.length;
        referenceSpectrum = new Array(nPoints).fill(0);
        samples.forEach(s => {
            s.values.forEach((v, i) => referenceSpectrum![i] += v);
        });
        referenceSpectrum = referenceSpectrum.map(v => v / samples.length);
    }

    const minLength = samples.reduce((min, s) => Math.min(min, s.values.length), Infinity);
    if (minLength === 0 || !isFinite(minLength)) return null;

    const X_processed = samples.map(s => {
        const spec = s.values.slice(0, minLength);
        return preprocessingSteps.length > 0
            ? applyPreprocessingLogic(spec, preprocessingSteps, referenceSpectrum)
            : spec;
    });

    const N = X_processed.length;
    const M = X_processed[0].length;
    const A = Math.min(nComponents, N - 1, M, 5); // Hasta 5 componentes principales

    const X = new Matrix(X_processed);

    // 2. Centrado por columnas (Media = 0)
    const meanVec = X.mean('column');
    const X_centered = X.clone();
    for (let i = 0; i < N; i++) {
        for (let j = 0; j < M; j++) {
            X_centered.set(i, j, X_centered.get(i, j) - meanVec[j]);
        }
    }

    // Varianza total inicial
    let totalVariance = 0;
    for (let i = 0; i < N; i++) {
        for (let j = 0; j < M; j++) {
            const val = X_centered.get(i, j);
            totalVariance += val * val;
        }
    }
    if (totalVariance <= 1e-12) totalVariance = 1;

    // 3. Algoritmo NIPALS para obtener Scores (T), Loadings (P) y Varianza Explicada
    let X_res = X_centered.clone();
    const T: number[][] = Array.from({ length: N }, () => new Array(A).fill(0));
    const P: number[][] = Array.from({ length: M }, () => new Array(A).fill(0));
    const varianceExplained: number[] = [];
    const varianceValues: number[] = [];

    for (let a = 0; a < A; a++) {
        let maxColIdx = 0;
        let maxVar = -1;
        for (let j = 0; j < Math.min(M, 10); j++) {
            let colSum = 0;
            for (let i = 0; i < N; i++) colSum += Math.abs(X_res.get(i, j));
            if (colSum > maxVar) {
                maxVar = colSum;
                maxColIdx = j;
            }
        }

        let t = X_res.getColumnVector(maxColIdx);
        let p = new Matrix(M, 1);
        let t_norm_sq = 0;

        for (let iter = 0; iter < 50; iter++) {
            t_norm_sq = t.transpose().mmul(t).get(0, 0);
            if (t_norm_sq < 1e-12) break;

            p = X_res.transpose().mmul(t).div(t_norm_sq);
            const p_norm = p.norm('frobenius');
            if (p_norm < 1e-12) break;
            p.div(p_norm);

            const t_new = X_res.mmul(p);
            
            let diff = 0;
            for (let i = 0; i < N; i++) {
                const d = t_new.get(i, 0) - t.get(i, 0);
                diff += d * d;
            }
            t = t_new;
            if (diff < 1e-9) break;
        }

        t_norm_sq = t.transpose().mmul(t).get(0, 0);
        
        for (let i = 0; i < N; i++) T[i][a] = t.get(i, 0);
        for (let j = 0; j < M; j++) P[j][a] = p.get(j, 0);

        const compVariance = t_norm_sq;
        varianceValues.push(compVariance);
        const percentVar = (compVariance / totalVariance) * 100;
        varianceExplained.push(isFinite(percentVar) ? percentVar : 0);

        const outer = t.mmul(p.transpose());
        X_res = X_res.sub(outer);
    }

    // Varianza acumulada
    const cumulativeVariance: number[] = [];
    let acc = 0;
    for (const v of varianceExplained) {
        acc += v;
        cumulativeVariance.push(Math.min(100, acc));
    }

    // 4. Cálculo de Varianza de cada Score (lambda_a)
    const lambda: number[] = [];
    for (let a = 0; a < A; a++) {
        let sumSq = 0;
        for (let i = 0; i < N; i++) sumSq += T[i][a] * T[i][a];
        const s2 = sumSq / (N - 1);
        lambda.push(s2 > 1e-9 ? s2 : 1e-9);
    }

    // 5. Cálculo de Hotelling T^2 y Mahalanobis GH por muestra
    const hotellingT2: number[] = new Array(N).fill(0);
    const ghDistances: number[] = new Array(N).fill(0);

    for (let i = 0; i < N; i++) {
        let t2 = 0;
        for (let a = 0; a < A; a++) {
            t2 += (T[i][a] * T[i][a]) / lambda[a];
        }
        hotellingT2[i] = t2;
        ghDistances[i] = Math.sqrt(t2 / A);
    }

    // 6. Cálculo de Residual Espectral Q (Distancia al Modelo) y Orthogonal Distance (OD)
    const qResiduals: number[] = new Array(N).fill(0);
    const odDistances: number[] = new Array(N).fill(0);
    for (let i = 0; i < N; i++) {
        let q = 0;
        for (let j = 0; j < M; j++) {
            const r = X_res.get(i, j);
            q += r * r;
        }
        qResiduals[i] = q;
        odDistances[i] = Math.sqrt(Math.max(0, q));
    }

    // 7. Límites estadísticos teóricos clásicos de Hotelling T^2 y Q
    let chi2_95 = 5.991;
    let chi2_99 = 9.210;
    if (A === 1) { chi2_95 = 3.841; chi2_99 = 6.635; }
    else if (A === 3) { chi2_95 = 7.815; chi2_99 = 11.345; }
    else if (A >= 4) { chi2_95 = 9.488; chi2_99 = 13.277; }

    const t2Limit95 = ((A * (N - 1)) / (N - A > 0 ? N - A : 1)) * (chi2_95 / A);
    const t2Limit99 = ((A * (N - 1)) / (N - A > 0 ? N - A : 1)) * (chi2_99 / A);

    const qMean = qResiduals.reduce((a, b) => a + b, 0) / N;
    const qVar = qResiduals.reduce((a, b) => a + Math.pow(b - qMean, 2), 0) / (N > 1 ? N - 1 : 1);
    const qSd = Math.sqrt(qVar);
    const qLimit95 = qMean + 2 * qSd;
    const qLimit99 = qMean + 3 * qSd;

    // 8. Cálculo de Modelos Avanzados: ROBPCA y Local Outlier Factor (LOF)
    const robpca = computeRobpcaMetrics(T, odDistances);
    const lof = computeLocalOutlierFactor(T);

    // 9. Empaquetar puntos de score con diagnóstico de anomalías multi-método
    let outlierCount = 0;
    const scorePoints: PcaScorePoint[] = samples.map((s, idx) => {
        const gh = ghDistances[idx];
        const t2 = hotellingT2[idx];
        const q = qResiduals[idx];
        const sd = robpca.sdValues[idx];
        const od = robpca.odValues[idx];
        const robpcaType = robpca.types[idx];
        const isRobpcaOutlier = robpca.isOutlier[idx];
        const lofScore = lof.lofScores[idx];
        const isLofOutlier = lof.isOutlier[idx];

        const isGhOutlier = gh > 3.0;
        const isT2Outlier = t2 > t2Limit99;
        const isQOutlier = q > qLimit99;

        // Criterio Quimiométrico:
        // Si ROBPCA lo identifica como 'good_leverage' (extremo químico limpio), NO lo eliminamos (es clave para calibración)
        // Se considera outlier si es bad_leverage, orthogonal, LOF anómalo, o excede los límites clásicos
        const isOutlier = (isRobpcaOutlier || isLofOutlier || isGhOutlier || isT2Outlier || isQOutlier) && robpcaType !== 'good_leverage';

        let outlierReason = '';
        if (robpcaType === 'bad_leverage') {
            outlierReason = `ROBPCA: Apalancamiento Dañino (SD=${sd.toFixed(2)} > ${robpca.cutoffSD.toFixed(2)}, OD=${od.toFixed(3)} > ${robpca.cutoffOD.toFixed(3)})`;
        } else if (robpcaType === 'orthogonal') {
            outlierReason = `ROBPCA: Outlier Ortogonal / Falla Física (OD=${od.toFixed(3)} > ${robpca.cutoffOD.toFixed(3)})`;
        } else if (robpcaType === 'good_leverage') {
            outlierReason = `ROBPCA: Apalancamiento Bueno (Extremo químico válido, conservar)`;
        } else if (isLofOutlier) {
            outlierReason = `LOF: Densidad Local Anómala (Factor ${lofScore.toFixed(2)} > ${lof.threshold.toFixed(2)})`;
        } else if (isGhOutlier && isQOutlier) {
            outlierReason = 'Outlier Extremo (GH > 3.0 y Residual Q muy alto)';
        } else if (isGhOutlier) {
            outlierReason = `Mahalanobis Alto (GH ${gh.toFixed(2)} > 3.0)`;
        } else if (isT2Outlier) {
            outlierReason = `Dispersión Extrema (Hotelling T² > 99%)`;
        } else if (isQOutlier) {
            outlierReason = `Residual Espectral Atípico (Q > 99%)`;
        }

        if (isOutlier) outlierCount++;

        return {
            id: s.id,
            pc1: T[idx][0],
            pc2: A > 1 ? T[idx][1] : 0,
            pc3: A > 2 ? T[idx][2] : 0,
            gh,
            hotellingT2: t2,
            qResidual: q,
            isOutlier,
            outlierReason: isOutlier || robpcaType === 'good_leverage' ? outlierReason : undefined,
            active: s.active,
            color: s.color || (isOutlier ? '#f43f5e' : (robpcaType === 'good_leverage' ? '#38bdf8' : (gh > 2.0 ? '#fbbf24' : '#10b981'))),
            analyticalValue: s.analyticalValue,
            robpcaSD: Number(sd.toFixed(3)),
            robpcaOD: Number(od.toFixed(4)),
            robpcaType,
            isRobpcaOutlier,
            lofScore: Number(lofScore.toFixed(3)),
            isLofOutlier
        };
    });

    const robpcaSummary = {
        regular: robpca.types.filter(t => t === 'regular').length,
        goodLeverage: robpca.types.filter(t => t === 'good_leverage').length,
        badLeverage: robpca.types.filter(t => t === 'bad_leverage').length,
        orthogonal: robpca.types.filter(t => t === 'orthogonal').length,
    };

    return {
        scores: scorePoints,
        varianceExplained,
        cumulativeVariance,
        t2Limit95,
        t2Limit99,
        qLimit95,
        qLimit99,
        outlierCount,
        totalCount: N,
        robpcaCutoffSD: Number(robpca.cutoffSD.toFixed(3)),
        robpcaCutoffOD: Number(robpca.cutoffOD.toFixed(4)),
        robpcaSummary,
        lofThreshold: lof.threshold,
        lofOutlierCount: lof.isOutlier.filter(Boolean).length
    };
}

export function runPcaAnalysis(
    samples: { id: string | number; values: number[]; color?: string; label?: string }[]
): PcaScore[] {
    if (samples.length < 2) return [];

    const minLength = samples.reduce((min, s) => Math.min(min, s.values.length), Infinity);
    if (minLength === 0 || !isFinite(minLength)) return [];
    
    const X_raw = samples.map(s => s.values.slice(0, minLength));
    const X = new Matrix(X_raw);
    const N = X.rows;
    const M = X.columns;

    const mean = X.mean('column');
    const X_centered = X.clone();
    for (let i = 0; i < N; i++) {
        for (let j = 0; j < M; j++) {
            X_centered.set(i, j, X_centered.get(i, j) - mean[j]);
        }
    }

    const scores = new Array(N).fill(0).map((_, i) => ({
        id: samples[i].id,
        pc1: 0,
        pc2: 0,
        color: samples[i].color || '#6366f1',
        label: samples[i].label || String(samples[i].id)
    }));

    let X_res = X_centered.clone();

    // PC1
    let t1 = X_res.getColumnVector(0);
    for (let iter = 0; iter < 20; iter++) {
        const t1_sq = t1.transpose().mmul(t1).get(0, 0);
        if (t1_sq < 1e-10) break;
        const p1 = X_res.transpose().mmul(t1).div(t1_sq);
        const p1_norm = p1.norm('frobenius');
        if (p1_norm < 1e-10) break;
        p1.div(p1_norm);
        t1 = X_res.mmul(p1);
    }
    
    let t1_sq_final = t1.transpose().mmul(t1).get(0, 0);
    if (t1_sq_final > 1e-10) {
        X_res = X_res.sub(t1.mmul(X_res.transpose().mmul(t1).div(t1_sq_final).transpose()));
    }

    // PC2
    let t2 = X_res.getColumnVector(0);
    for (let iter = 0; iter < 20; iter++) {
        const t2_sq = t2.transpose().mmul(t2).get(0, 0);
        if (t2_sq < 1e-10) break;
        const p2 = X_res.transpose().mmul(t2).div(t2_sq);
        const p2_norm = p2.norm('frobenius');
        if (p2_norm < 1e-10) break;
        p2.div(p2_norm);
        t2 = X_res.mmul(p2);
    }

    for (let i = 0; i < N; i++) {
        scores[i].pc1 = t1.get(i, 0);
        scores[i].pc2 = t2.get(i, 0);
    }

    return scores;
}

// ===============================================
// MÓDULO DE CONTROL DE CALIDAD (IDENTIDAD)
// ===============================================

import { IngredientLibrary, ClassificationResult } from '../types';

export function createIngredientLibrary(name: string, samples: { id: string | number; values: number[] }[]): IngredientLibrary {
    if (samples.length === 0) throw new Error("Se necesitan muestras para crear una biblioteca.");
    
    const nPoints = samples[0].values.length;
    const averageSpectrum = new Array(nPoints).fill(0);
    const stdDevSpectrum = new Array(nPoints).fill(0);
    
    // Calcular promedio
    samples.forEach(s => {
        s.values.forEach((v, i) => {
            averageSpectrum[i] += v;
        });
    });
    averageSpectrum.forEach((v, i) => averageSpectrum[i] = v / samples.length);
    
    // Calcular desviación estándar y distancias internas para el umbral
    const internalDistances: number[] = [];
    samples.forEach(s => {
        let dist = 0;
        s.values.forEach((v, i) => {
            const diff = v - averageSpectrum[i];
            stdDevSpectrum[i] += diff * diff;
            dist += diff * diff;
        });
        internalDistances.push(Math.sqrt(dist));
    });
    
    stdDevSpectrum.forEach((v, i) => stdDevSpectrum[i] = Math.sqrt(v / samples.length));
    
    // El umbral se define como el promedio de distancias internas + 3 desviaciones estándar de esas distancias
    const meanDist = internalDistances.reduce((a, b) => a + b, 0) / internalDistances.length;
    const stdDist = Math.sqrt(internalDistances.map(d => Math.pow(d - meanDist, 2)).reduce((a, b) => a + b, 0) / internalDistances.length);
    const threshold = meanDist + (3 * stdDist);

    return {
        id: `lib_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name,
        samples,
        averageSpectrum,
        stdDevSpectrum,
        threshold: threshold || 1.0 // Fallback
    };
}

function calculateCorrelation(a: number[], b: number[]): number {
    const n = a.length;
    let sumA = 0, sumB = 0, sumAA = 0, sumBB = 0, sumAB = 0;
    for (let i = 0; i < n; i++) {
        sumA += a[i];
        sumB += b[i];
        sumAA += a[i] * a[i];
        sumBB += b[i] * b[i];
        sumAB += a[i] * b[i];
    }
    const num = n * sumAB - sumA * sumB;
    const den = Math.sqrt((n * sumAA - sumA * sumA) * (n * sumBB - sumB * sumB));
    return den === 0 ? 0 : num / den;
}

export function classifySpectrum(spectrum: number[], libraries: IngredientLibrary[]): ClassificationResult | null {
    if (libraries.length === 0) return null;

    let bestMatch: IngredientLibrary | null = null;
    let minDistance = Infinity;
    let maxCorrelation = -1;

    const results = libraries.map(lib => {
        // Asegurar que comparamos la misma cantidad de puntos
        const n = Math.min(spectrum.length, lib.averageSpectrum.length);
        const specA = spectrum.slice(0, n);
        const specB = lib.averageSpectrum.slice(0, n);

        let dist = 0;
        for (let i = 0; i < n; i++) {
            const diff = specA[i] - specB[i];
            dist += diff * diff;
        }
        
        const finalDist = Math.sqrt(dist);
        const correlation = calculateCorrelation(specA, specB);
        
        return { lib, dist: finalDist, correlation };
    });

    // Criterio de selección riguroso: 
    // 1. Debe tener una correlación alta (> 0.95) para ser considerado el mismo ingrediente
    // 2. Entre los que tienen correlación alta, elegimos el de menor distancia
    const validMatches = results.filter(r => r.correlation > 0.90);
    
    if (validMatches.length === 0) {
        // Si ninguno correlaciona bien, buscamos el "menos malo" pero con confianza baja
        const absoluteBest = results.sort((a, b) => b.correlation - a.correlation)[0];
        bestMatch = absoluteBest.lib;
        minDistance = absoluteBest.dist;
        maxCorrelation = absoluteBest.correlation;
    } else {
        const best = validMatches.sort((a, b) => a.dist - b.dist)[0];
        bestMatch = best.lib;
        minDistance = best.dist;
        maxCorrelation = best.correlation;
    }

    if (!bestMatch) return null;

    const match = bestMatch as IngredientLibrary;
    
    // Confianza Rigurosa: Combinación de Distancia y Correlación
    // Si la correlación es baja, la confianza cae exponencialmente
    const distScore = Math.max(0, 1 - (minDistance / (match.threshold * 1.5)));
    const corrScore = maxCorrelation > 0.98 ? 1 : (maxCorrelation > 0.90 ? 0.5 : 0);
    
    let confidence = (distScore * 0.4 + maxCorrelation * 0.6) * 100;
    
    // Penalización crítica: Si la forma no coincide, no es el producto
    if (maxCorrelation < 0.95) confidence *= 0.5;
    if (maxCorrelation < 0.85) confidence = 0;

    const isConforming = minDistance <= match.threshold && maxCorrelation > 0.97;

    return {
        ingredientId: match.id,
        ingredientName: match.name,
        confidence: Math.min(100, Math.max(0, confidence)),
        distance: minDistance,
        isConforming,
        details: {
            meanDistance: minDistance,
            threshold: match.threshold
        }
    };
}

// ===============================================
// MOTOR DE RECOMENDACIÓN ANALÍTICA DINÁMICA
// ===============================================

export function arePreprocessingStepsEqual(a: PreprocessingStep[], b: PreprocessingStep[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].method !== b[i].method) return false;
        const paramsA = a[i].params || {};
        const paramsB = b[i].params || {};
        const keysA = Object.keys(paramsA);
        const keysB = Object.keys(paramsB);
        if (keysA.length !== keysB.length) return false;
        for (const k of keysA) {
            if (paramsA[k] !== paramsB[k]) return false;
        }
    }
    return true;
}

export function diagnoseSpectralData(wavelengths: number[], samples: Sample[]): SpectralDiagnostic {
    const activeSamples = samples.filter(s => s.active && s.values && s.values.length > 0);
    const nWl = wavelengths.length;

    // Valores por defecto seguros si no hay datos suficientes
    if (nWl < 5 || activeSamples.length === 0) {
        const defaultComb1: RecommendedCombination = {
            id: 'comb-1',
            rank: 1,
            rankLabel: '⭐ Mejor Opción (#1)',
            score: 96,
            badge: 'Estándar FOSS / Gold Standard • Idoneidad 96%',
            name: 'SNV + 2ª Derivada FOSS (2,4,4,1)',
            focus: 'Máxima separación de bandas químicas solapadas y eliminación de línea base.',
            description: 'La formulación más utilizada en espectroscopía NIR de granos, harinas y forrajes.',
            rationale: 'SNV normaliza las diferencias de empaque y tamaño de partícula; 2,4,4,1 aísla armónicos C-H, N-H y O-H.',
            steps: [
                { method: 'snv', params: {} },
                { method: 'winisi2441', params: {} }
            ]
        };
        const defaultComb2: RecommendedCombination = {
            id: 'comb-2',
            rank: 2,
            rankLabel: '🥈 2ª Mejor Opción (#2)',
            score: 88,
            badge: 'Filtro Robusto / Matrices Complejas • Idoneidad 88%',
            name: 'SNV + 1ª Derivada FOSS (1,4,4,1)',
            focus: 'Equilibrio ideal entre eliminación de pendiente y máxima relación señal/ruido.',
            description: 'Altamente robusta frente a fluctuaciones de temperatura y muestras heterogéneas.',
            rationale: 'La 1ª derivada neutraliza el corrimiento paralelo sin amplificar el ruido aleatorio como la 2ª derivada.',
            steps: [
                { method: 'snv', params: {} },
                { method: 'winisi1441', params: {} }
            ]
        };
        const defaultComb3: RecommendedCombination = {
            id: 'comb-3',
            rank: 3,
            rankLabel: '🥉 3ª Opción (#3)',
            score: 81,
            badge: 'Bajo Ruido / Morfología Directa • Idoneidad 81%',
            name: 'MSC + Suavizado Savitzky-Golay (w=9)',
            focus: 'Preservación de perfiles de absorción y reducción de factores latentes PLS.',
            description: 'Normalización física rigurosa respecto al espectro medio del lote sin artefactos derivados.',
            rationale: 'MSC alinea la pendiente y offset contra la media grupal; el filtro polinomial elimina ruido instrumental.',
            steps: [
                { method: 'msc', params: {} },
                { method: 'savgolsmooth', params: { windowSize: 9, polynomialOrder: 2 } }
            ]
        };

        return {
            deltaLambda: 2.0,
            pointsCount: nWl,
            scatterLevel: 'moderate',
            scatterRatio: 0.25,
            noiseLevel: 'low',
            noiseRatio: 0.001,
            baselineCurvature: false,
            recommendedSteps: defaultComb1.steps,
            title: defaultComb1.name,
            description: defaultComb1.description,
            rationale: defaultComb1.rationale,
            combinations: [defaultComb1, defaultComb2, defaultComb3]
        };
    }

    // 1. Espaciado espectral medio (Resolución Δλ)
    const span = Math.abs(wavelengths[nWl - 1] - wavelengths[0]);
    const deltaLambda = span / Math.max(1, nWl - 1);

    // 2. Dispersión por tamaño de partícula (Scatter / Baseline Offset)
    // Medias de cada muestra
    const sampleMeans = activeSamples.map(s => {
        const sum = s.values.reduce((acc, v) => acc + v, 0);
        return sum / s.values.length;
    });

    const overallMean = sampleMeans.reduce((acc, m) => acc + m, 0) / sampleMeans.length;
    const offsetVariance = sampleMeans.reduce((acc, m) => acc + Math.pow(m - overallMean, 2), 0) / sampleMeans.length;
    const offsetStd = Math.sqrt(offsetVariance);

    // Desviación promedio dentro de las muestras (forma espectral intrínseca)
    const withinSampleStds = activeSamples.map(s => {
        const m = s.values.reduce((acc, v) => acc + v, 0) / s.values.length;
        const variance = s.values.reduce((acc, v) => acc + Math.pow(v - m, 2), 0) / s.values.length;
        return Math.sqrt(variance);
    });
    const avgShapeStd = withinSampleStds.reduce((acc, v) => acc + v, 0) / withinSampleStds.length;
    const scatterRatio = avgShapeStd > 1e-6 ? (offsetStd / avgShapeStd) : 0;

    let scatterLevel: 'high' | 'moderate' | 'low' = 'low';
    if (scatterRatio > 0.35) {
        scatterLevel = 'high';
    } else if (scatterRatio > 0.12) {
        scatterLevel = 'moderate';
    }

    // 3. Ruido de alta frecuencia (Roughness / 2ª diferencia)
    // Espectro promedio
    const meanSpectrum = new Array(nWl).fill(0);
    for (const s of activeSamples) {
        for (let i = 0; i < nWl; i++) {
            meanSpectrum[i] += s.values[i];
        }
    }
    for (let i = 0; i < nWl; i++) {
        meanSpectrum[i] /= activeSamples.length;
    }

    let minVal = meanSpectrum[0];
    let maxVal = meanSpectrum[0];
    for (let i = 1; i < nWl; i++) {
        if (meanSpectrum[i] < minVal) minVal = meanSpectrum[i];
        if (meanSpectrum[i] > maxVal) maxVal = meanSpectrum[i];
    }
    const valRange = Math.max(1e-6, maxVal - minVal);

    let sumDiff2 = 0;
    for (let i = 1; i < nWl - 1; i++) {
        const d2 = Math.abs(meanSpectrum[i + 1] - 2 * meanSpectrum[i] + meanSpectrum[i - 1]);
        sumDiff2 += d2;
    }
    const avgDiff2 = sumDiff2 / Math.max(1, nWl - 2);
    const noiseRatio = avgDiff2 / valRange;

    let noiseLevel: 'low' | 'moderate' | 'high' = 'low';
    if (noiseRatio > 0.008) {
        noiseLevel = 'high';
    } else if (noiseRatio > 0.002) {
        noiseLevel = 'moderate';
    }

    // 4. Tendencia o curvatura de línea base (Detrend check)
    let baselineCurvature = false;
    if (nWl >= 10) {
        const midIdx = Math.floor(nWl / 2);
        const linearExpected = (meanSpectrum[0] + meanSpectrum[nWl - 1]) / 2;
        const actualMid = meanSpectrum[midIdx];
        if (Math.abs(actualMid - linearExpected) / valRange > 0.25) {
            baselineCurvature = true;
        }
    }

    // =========================================================================
    // 5. CÁLCULO DINÁMICO DE LAS 3 COMBINACIONES ÓPTIMAS
    // =========================================================================

    // --- OPCIÓN 1: Estándar de la Industria (Máxima Separación de Bandas) ---
    const comb1Steps: PreprocessingStep[] = [];
    let comb1Name = '';
    let comb1Badge = 'Recomendada (Máxima Resolución)';
    let comb1Focus = 'Máxima resolución de picos químicos solapados y eliminación de línea base.';
    let comb1Rationale = '';

    if (baselineCurvature && scatterLevel === 'high') {
        comb1Steps.push({ method: 'snv', params: {} });
        comb1Steps.push({ method: 'detrend', params: {} });
    } else {
        comb1Steps.push({ method: 'snv', params: {} });
    }

    const scatterLabel = comb1Steps.length > 1 ? 'SNV + Detrend' : 'SNV';

    if (deltaLambda <= 1.0) {
        if (noiseLevel === 'high') {
            comb1Steps.push({ method: 'savgol2', params: { windowSize: 17, polynomialOrder: 2 } });
            comb1Name = `${scatterLabel} + 2ª Derivada SG (w=17)`;
            comb1Rationale = `Para alta densidad (Δλ = ${deltaLambda.toFixed(1)} nm) con ruido detectable (${(noiseRatio * 100).toFixed(2)}%), una ventana de 17 puntos amortigua el ruido instrumental mientras separa bandas estrechas.`;
        } else {
            comb1Steps.push({ method: 'winisi1881', params: {} });
            comb1Name = `${scatterLabel} + Derivada Norris 1,8,8,1`;
            comb1Rationale = `Con alta resolución (Δλ = ${deltaLambda.toFixed(1)} nm, ${nWl} canales), la fórmula Norris 1,8,8,1 (Gap 8) aísla hombros químicos finos sin inflar el ruido base.`;
        }
    } else if (deltaLambda <= 3.5) {
        if (noiseLevel === 'high') {
            comb1Steps.push({ method: 'savgol2', params: { windowSize: 13, polynomialOrder: 2 } });
            comb1Name = `${scatterLabel} + 2ª Derivada SG (w=13)`;
            comb1Rationale = `Para resolución estándar NIR (Δλ = ${deltaLambda.toFixed(1)} nm) con ruido residual, Savitzky-Golay (w=13) filtra oscilaciones de alta frecuencia y separa picos C-H, N-H y O-H.`;
        } else {
            comb1Steps.push({ method: 'winisi2441', params: {} });
            comb1Name = `${scatterLabel} + 2ª Derivada FOSS (2,4,4,1)`;
            comb1Badge = 'Recomendada (Gold Standard NIR)';
            comb1Rationale = `La referencia absoluta en quimiometría NIR (FOSS / WinISI): SNV neutraliza diferencias de empaque y 2,4,4,1 suprime el fondo espectral aislando las bandas analíticas.`;
        }
    } else {
        comb1Steps.push({ method: 'savgol2', params: { windowSize: 7, polynomialOrder: 2 } });
        comb1Name = `${scatterLabel} + 2ª Derivada SG (w=7)`;
        comb1Rationale = `Para espaciado amplio entre canales (Δλ = ${deltaLambda.toFixed(1)} nm), una ventana compacta de 7 puntos preserva los extremos del espectro sin pérdida excesiva de bordes.`;
    }

    // --- CANDIDATO B: Corrección Física Directa (Bajo Ruido & Preservación de Morfología) ---
    const comb2Steps: PreprocessingStep[] = [];
    const useMsc = scatterLevel === 'high';
    const scatterMethod = useMsc ? 'msc' : 'snv';
    const scatterMethodName = useMsc ? 'MSC' : 'SNV';
    comb2Steps.push({ method: scatterMethod, params: {} });

    // Ventana adaptativa de suavizado Savitzky-Golay
    let smoothWindow = 9;
    if (noiseLevel === 'high') {
        smoothWindow = deltaLambda <= 1.5 ? 15 : 11;
    } else if (noiseLevel === 'moderate') {
        smoothWindow = deltaLambda <= 1.5 ? 11 : 9;
    } else {
        smoothWindow = deltaLambda <= 1.5 ? 9 : 7;
    }
    if (smoothWindow % 2 === 0) smoothWindow += 1;
    smoothWindow = Math.min(smoothWindow, Math.max(5, Math.floor(nWl / 3) * 2 + 1));

    comb2Steps.push({ method: 'savgolsmooth', params: { windowSize: smoothWindow, polynomialOrder: 2 } });

    // --- CANDIDATO C: Filtro Robusto / 1ª Derivada (Matrices Heterogéneas & En Línea) ---
    const comb3Steps: PreprocessingStep[] = [];
    if (baselineCurvature) {
        comb3Steps.push({ method: 'snv', params: {} });
        comb3Steps.push({ method: 'detrend', params: {} });
    } else {
        comb3Steps.push({ method: 'snv', params: {} });
    }
    const comb3ScatterLabel = comb3Steps.length > 1 ? 'SNV + Detrend' : 'SNV';
    let comb3Name = '';
    let comb3Rationale = '';

    if (deltaLambda <= 1.0) {
        const sgWindow = noiseLevel === 'high' ? 15 : 11;
        comb3Steps.push({ method: 'savgol1', params: { windowSize: sgWindow, polynomialOrder: 2 } });
        comb3Name = `${comb3ScatterLabel} + 1ª Derivada SG (w=${sgWindow})`;
        comb3Rationale = `La 1ª derivada con ventana de ${sgWindow} puntos suprime el desplazamiento de fondo con mucha mayor tolerancia al ruido que una 2ª derivada en alta resolución.`;
    } else if (deltaLambda <= 3.5) {
        comb3Steps.push({ method: 'winisi1441', params: {} });
        comb3Name = `${comb3ScatterLabel} + 1ª Derivada FOSS (1,4,4,1)`;
        comb3Rationale = `La 1ª derivada 1,4,4,1 convierte los máximos de absorción en cruces por cero sin cuadruplicar el ruido, ofreciendo máxima robustez ante variaciones térmicas y matrices heterogéneas.`;
    } else {
        comb3Steps.push({ method: 'savgol1', params: { windowSize: 7, polynomialOrder: 2 } });
        comb3Name = `${comb3ScatterLabel} + 1ª Derivada SG (w=7)`;
        comb3Rationale = `Una 1ª derivada compacta de 7 puntos corrige la deriva de línea base manteniendo los bordes espectrales intactos.`;
    }

    // =========================================================================
    // 6. EVALUACIÓN Y ORDENACIÓN QUIMIOMÉTRICA DE LAS MEJORES OPCIONES (1, 2, 3)
    // =========================================================================
    // Calculamos la puntuación de idoneidad quimiométrica (0-100) según la física espectral
    let scoreComb1 = 94; // 2ª Derivada + Corrección de dispersión (Máxima resolución)
    let scoreComb2 = 82; // Corrección física directa (MSC/SNV + Suavizado Savitzky-Golay)
    let scoreComb3 = 87; // Filtro Robusto (1ª Derivada)

    if (noiseLevel === 'low') {
        scoreComb1 += 4; // 98% (Inmejorable para desolapar bandas cuando no hay ruido)
        scoreComb3 -= 1; // 86%
        scoreComb2 -= 2; // 80%
    } else if (noiseLevel === 'moderate') {
        scoreComb1 -= 3; // 91%
        scoreComb3 += 4; // 91%
        scoreComb2 += 3; // 85%
    } else {
        // En ruido alto, la 2ª derivada amplifica drásticamente el ruido: penalización estricta
        scoreComb1 -= 22; // 72%
        scoreComb3 += 9;  // 96% -> asciende al puesto #1
        scoreComb2 += 8;  // 90% -> asciende al puesto #2
    }

    if (scatterLevel === 'high') {
        scoreComb2 += 4;
        scoreComb3 += 2;
    }

    if (baselineCurvature) {
        scoreComb1 += 2;
        scoreComb3 += 3;
        scoreComb2 -= 4; // sin derivada le cuesta más compensar curvatura fuerte
    }

    if (deltaLambda <= 1.0) {
        scoreComb1 += 2;
    } else if (deltaLambda > 5.0) {
        scoreComb1 -= 4;
        scoreComb2 += 3;
    }

    const rawCandidates = [
        {
            key: 'comb-deriv2',
            baseBadge: 'Máxima Resolución de Bandas',
            name: comb1Name,
            focus: comb1Focus,
            description: `Diseñada para resolver sobretonos C-H, N-H y O-H eliminando completamente la pendiente y deriva de fondo.`,
            rationale: comb1Rationale,
            steps: comb1Steps,
            score: Math.min(99, Math.max(65, Math.round(scoreComb1)))
        },
        {
            key: 'comb-direct',
            baseBadge: 'Morfología Física / Bajo Ruido',
            name: `${scatterMethodName} + Suavizado Savitzky-Golay (w=${smoothWindow})`,
            focus: 'Preservación de forma de picos sin artefactos numéricos de derivada.',
            description: `Normalización física rigurosa respecto al lote que previene la amplificación de ruido residual.`,
            rationale: `Al omitir derivadas numéricas, se preserva la relación de absorbancia lineal (Beer-Lambert) y se evita inflar el error SECV, permitiendo modelos PLS con menos componentes latentes.`,
            steps: comb2Steps,
            score: Math.min(99, Math.max(60, Math.round(scoreComb2)))
        },
        {
            key: 'comb-deriv1',
            baseBadge: 'Filtro Robusto / Señal Estable',
            name: comb3Name,
            focus: 'Compromiso balanceado entre eliminación de pendiente y alta relación señal/ruido.',
            description: `Excelente estabilidad a largo plazo para muestras heterogéneas o monitoreo en planta.`,
            rationale: comb3Rationale,
            steps: comb3Steps,
            score: Math.min(99, Math.max(60, Math.round(scoreComb3)))
        }
    ];

    // ORDENAR RIGUROSAMENTE DE MAYOR A MENOR IDONEIDAD
    rawCandidates.sort((a, b) => b.score - a.score);

    // Asignar IDs canónicos ('comb-1', 'comb-2', 'comb-3') en orden estricto de mejor opción
    const sortedCombinations: RecommendedCombination[] = rawCandidates.map((c, index) => {
        const rank = index + 1;
        const rankLabel = rank === 1
            ? '⭐ Opción 1: Mejor Opción Recomendada'
            : rank === 2
                ? '🥈 Opción 2: Segunda Mejor Alternativa'
                : '🥉 Opción 3: Tercera Opción Especializada';

        return {
            id: `comb-${rank}`,
            rank,
            rankLabel,
            score: c.score,
            badge: `${c.baseBadge} • Idoneidad ${c.score}%`,
            name: c.name,
            focus: c.focus,
            description: c.description,
            rationale: c.rationale,
            steps: c.steps
        };
    });

    const bestComb = sortedCombinations[0];

    return {
        deltaLambda,
        pointsCount: nWl,
        scatterLevel,
        scatterRatio,
        noiseLevel,
        noiseRatio,
        baselineCurvature,
        recommendedSteps: bestComb.steps,
        title: bestComb.name,
        description: bestComb.description,
        rationale: bestComb.rationale,
        combinations: sortedCombinations
    };
}


export interface DivinerResultItem {
    id: string;
    recipeName: string;
    preprocessingSteps: PreprocessingStep[];
    components: number;
    sec: number;
    secv: number;
    r2: number;
    q2: number;
    slope: number;
    offset: number;
    modelResults: ModelResults;
}

export function runMiniDiviner(activeSamples: Sample[]): DivinerResultItem[] {
    const recipes: { name: string; steps: PreprocessingStep[] }[] = [
        { name: 'Crudo (Sin Preprocesamiento)', steps: [] },
        { name: 'SNV (Standard Normal Variate)', steps: [{ method: 'snv', params: {} }] },
        { name: '1ª Derivada FOSS (1,4,4,1)', steps: [{ method: 'winisi1441', params: {} }] },
        { name: 'MSC (Multiplicative Scatter Corr.)', steps: [{ method: 'msc', params: {} }] }
    ];

    const N = activeSamples.length;
    const maxLVs = Math.min(8, Math.max(2, N - 3));
    const minLVs = Math.min(2, maxLVs);

    const allResults: DivinerResultItem[] = [];
    let idCounter = 1;

    recipes.forEach(recipe => {
        for (let k = minLVs; k <= maxLVs; k++) {
            try {
                const res = runPlsAnalysis(activeSamples, recipe.steps, k);
                allResults.push({
                    id: `diviner-${idCounter++}`,
                    recipeName: recipe.name,
                    preprocessingSteps: recipe.steps,
                    components: k,
                    sec: res.model.sec,
                    secv: res.model.secv,
                    r2: res.model.r2,
                    q2: res.model.q2,
                    slope: res.model.slope,
                    offset: res.model.offset,
                    modelResults: res
                });
            } catch (e) {
                // Omitir combinaciones incompatibles
            }
        }
    });

    // Ordenar de menor SECV (RMSECV) a mayor (mejor modelo primero)
    allResults.sort((a, b) => a.secv - b.secv);
    return allResults;
}

// ===============================================
// SELECCIÓN DE MUESTRAS REPRESENTATIVAS Y REDUNDANCIA (WinISI SELECT NH / CUPO EXACTO)
// ===============================================

export interface RedundancyPcaSpace {
    sampleIds: (string | number)[];
    sampleActive: boolean[];
    analyticalValues: number[];
    activeIndices: number[];
    scores: number[][]; // [sampleIdx][pcIdx] para todas las muestras proyectadas sobre PCA activo
    lambda: number[]; // Varianza de cada PC sobre muestras activas
    varianceExplained: number[];
    cumulativeVariance: number[];
    maxComponents: number;
}

export function prepareRedundancyPcaSpace(
    samples: Sample[],
    preprocessingSteps: PreprocessingStep[] = [],
    maxComponentsLimit: number = 8
): RedundancyPcaSpace | null {
    const activeIndices: number[] = [];
    samples.forEach((s, idx) => {
        if (s.active) activeIndices.push(idx);
    });

    const nActive = activeIndices.length;
    if (nActive < 3) return null;

    const minLength = samples.reduce((min, s) => Math.min(min, s.values.length), Infinity);
    if (minLength === 0 || !isFinite(minLength)) return null;

    const activeSamples = activeIndices.map(idx => samples[idx]);

    let referenceSpectrum: number[] | undefined = undefined;
    if (preprocessingSteps.some(s => s.method === 'msc')) {
        referenceSpectrum = new Array(minLength).fill(0);
        activeSamples.forEach(s => {
            for (let j = 0; j < minLength; j++) {
                referenceSpectrum![j] += s.values[j];
            }
        });
        referenceSpectrum = referenceSpectrum.map(v => v / nActive);
    }

    const X_all_proc = samples.map(s => {
        const spec = s.values.slice(0, minLength);
        return preprocessingSteps.length > 0
            ? applyPreprocessingLogic(spec, preprocessingSteps, referenceSpectrum)
            : spec;
    });

    const X_active_proc = activeIndices.map(idx => X_all_proc[idx]);
    const M = minLength;
    const A = Math.min(maxComponentsLimit, nActive - 1, M);
    if (A < 1) return null;

    const X_act = new Matrix(X_active_proc);
    const meanVec = X_act.mean('column');
    const X_centered = X_act.clone();
    for (let i = 0; i < nActive; i++) {
        for (let j = 0; j < M; j++) {
            X_centered.set(i, j, X_centered.get(i, j) - meanVec[j]);
        }
    }

    let totalVariance = 0;
    for (let i = 0; i < nActive; i++) {
        for (let j = 0; j < M; j++) {
            const v = X_centered.get(i, j);
            totalVariance += v * v;
        }
    }
    if (totalVariance <= 1e-12) totalVariance = 1;

    let X_res = X_centered.clone();
    const P: number[][] = Array.from({ length: M }, () => new Array(A).fill(0));
    const T_active: number[][] = Array.from({ length: nActive }, () => new Array(A).fill(0));
    const varianceExplained: number[] = [];

    for (let a = 0; a < A; a++) {
        let maxColIdx = 0;
        let maxVar = -1;
        for (let j = 0; j < Math.min(M, 20); j++) {
            let colSum = 0;
            for (let i = 0; i < nActive; i++) colSum += Math.abs(X_res.get(i, j));
            if (colSum > maxVar) {
                maxVar = colSum;
                maxColIdx = j;
            }
        }

        let t = X_res.getColumnVector(maxColIdx);
        let p = new Matrix(M, 1);

        for (let iter = 0; iter < 45; iter++) {
            const t_sq = t.transpose().mmul(t).get(0, 0);
            if (t_sq < 1e-12) break;

            p = X_res.transpose().mmul(t).div(t_sq);
            const p_norm = p.norm('frobenius');
            if (p_norm < 1e-12) break;
            p.div(p_norm);

            const t_new = X_res.mmul(p);
            let diff = 0;
            for (let i = 0; i < nActive; i++) {
                const d = t_new.get(i, 0) - t.get(i, 0);
                diff += d * d;
            }
            t = t_new;
            if (diff < 1e-9) break;
        }

        const t_sq = t.transpose().mmul(t).get(0, 0);
        for (let i = 0; i < nActive; i++) T_active[i][a] = t.get(i, 0);
        for (let j = 0; j < M; j++) P[j][a] = p.get(j, 0);

        const pct = (t_sq / totalVariance) * 100;
        varianceExplained.push(isFinite(pct) ? pct : 0);

        const outer = t.mmul(p.transpose());
        X_res = X_res.sub(outer);
    }

    const cumulativeVariance: number[] = [];
    let acc = 0;
    for (const v of varianceExplained) {
        acc += v;
        cumulativeVariance.push(Math.min(100, acc));
    }

    const lambda: number[] = [];
    for (let a = 0; a < A; a++) {
        let sumSq = 0;
        for (let i = 0; i < nActive; i++) sumSq += T_active[i][a] * T_active[i][a];
        const s2 = sumSq / Math.max(1, nActive - 1);
        lambda.push(s2 > 1e-9 ? s2 : 1e-9);
    }

    // Proyectar todas las muestras (activas e inactivas) sobre los loadings P
    const scores: number[][] = X_all_proc.map(spec => {
        const rowScores = new Array(A).fill(0);
        for (let a = 0; a < A; a++) {
            let dot = 0;
            for (let j = 0; j < M; j++) {
                dot += (spec[j] - meanVec[j]) * P[j][a];
            }
            rowScores[a] = dot;
        }
        return rowScores;
    });

    return {
        sampleIds: samples.map(s => s.id),
        sampleActive: samples.map(s => s.active),
        analyticalValues: samples.map(s => s.analyticalValue),
        activeIndices,
        scores,
        lambda,
        varianceExplained,
        cumulativeVariance,
        maxComponents: A
    };
}

export function evaluateSpectralRedundancy(
    space: RedundancyPcaSpace,
    options: {
        mode: RedundancyMode;
        nhThreshold: number;
        targetQuota: number;
        componentsMode: 'auto' | 'manual';
        manualComponents: number;
    }
): RedundancyAnalysisResult {
    const { mode, nhThreshold, targetQuota, componentsMode, manualComponents } = options;
    const nActive = space.activeIndices.length;

    // Elegir número de PCs: en modo auto, mínimo >= 2 PCs que cubra >= 99% de varianza
    let componentsUsed = Math.min(space.maxComponents, Math.max(1, manualComponents));
    if (componentsMode === 'auto') {
        const idx99 = space.cumulativeVariance.findIndex((c, idx) => idx >= 1 && c >= 99.0);
        componentsUsed = idx99 !== -1 ? idx99 + 1 : space.maxComponents;
    }
    componentsUsed = Math.max(1, Math.min(space.maxComponents, componentsUsed));

    const invStd = new Float64Array(componentsUsed);
    for (let a = 0; a < componentsUsed; a++) {
        invStd[a] = 1 / Math.sqrt(Math.max(1e-9, space.lambda[a]));
    }

    // Coordenadas estandarizadas Z para muestras activas
    const Z = space.activeIndices.map(origIdx => {
        const sc = space.scores[origIdx];
        const z = new Float64Array(componentsUsed);
        for (let a = 0; a < componentsUsed; a++) {
            z[a] = sc[a] * invStd[a];
        }
        return z;
    });

    const ghActive = new Float64Array(nActive);
    for (let i = 0; i < nActive; i++) {
        let sumSq = 0;
        const zi = Z[i];
        for (let a = 0; a < componentsUsed; a++) {
            sumSq += zi[a] * zi[a];
        }
        ghActive[i] = Math.sqrt(sumSq / componentsUsed);
    }

    // Matriz de distancias NH por pares (nActive <= ~1000 en flujo habitual)
    const nhDist = new Float64Array(nActive * nActive);
    const nearestNeighborNh = new Float64Array(nActive);
    nearestNeighborNh.fill(Infinity);

    const invA = 1 / componentsUsed;
    for (let i = 0; i < nActive; i++) {
        const zi = Z[i];
        for (let j = i + 1; j < nActive; j++) {
            const zj = Z[j];
            let sumSq = 0;
            for (let a = 0; a < componentsUsed; a++) {
                const d = zi[a] - zj[a];
                sumSq += d * d;
            }
            const nh = Math.sqrt(sumSq * invA);
            nhDist[i * nActive + j] = nh;
            nhDist[j * nActive + i] = nh;
            if (nh < nearestNeighborNh[i]) nearestNeighborNh[i] = nh;
            if (nh < nearestNeighborNh[j]) nearestNeighborNh[j] = nh;
        }
    }

    const isRep = new Uint8Array(nActive);

    if (mode === 'nh_threshold') {
        // Algoritmo clásico WinISI SELECT (Cobertura de vecindario por NH)
        const eliminated = new Uint8Array(nActive);
        let remaining = nActive;

        while (remaining > 0) {
            let bestIdx = -1;
            let bestNeighbors = -1;
            let bestAvgDist = Infinity;
            let bestGh = Infinity;

            for (let i = 0; i < nActive; i++) {
                if (eliminated[i]) continue;
                let count = 0;
                let distSum = 0;
                const rowOffset = i * nActive;
                for (let j = 0; j < nActive; j++) {
                    if (eliminated[j] || i === j) continue;
                    const d = nhDist[rowOffset + j];
                    if (d < nhThreshold) {
                        count++;
                        distSum += d;
                    }
                }
                const avgDist = count > 0 ? distSum / count : 0;
                const gh = ghActive[i];

                if (
                    count > bestNeighbors ||
                    (count === bestNeighbors && avgDist < bestAvgDist - 1e-9) ||
                    (count === bestNeighbors && Math.abs(avgDist - bestAvgDist) <= 1e-9 && gh < bestGh)
                ) {
                    bestIdx = i;
                    bestNeighbors = count;
                    bestAvgDist = avgDist;
                    bestGh = gh;
                }
            }

            if (bestIdx === -1) break;

            isRep[bestIdx] = 1;
            eliminated[bestIdx] = 1;
            remaining--;

            const rowOffset = bestIdx * nActive;
            for (let j = 0; j < nActive; j++) {
                if (!eliminated[j] && nhDist[rowOffset + j] < nhThreshold) {
                    eliminated[j] = 1;
                    remaining--;
                }
            }
        }
    } else {
        // Modo Cupo Exacto: Selección Kennard-Stone sobre distancia NH en espacio PCA
        const clampedQuota = Math.max(1, Math.min(nActive, Math.round(targetQuota)));
        if (clampedQuota >= nActive) {
            isRep.fill(1);
        } else {
            // 1. Anclar en la muestra más cercana al centroide espectral (menor GH)
            let firstIdx = 0;
            let minGh = ghActive[0];
            for (let i = 1; i < nActive; i++) {
                if (ghActive[i] < minGh) {
                    minGh = ghActive[i];
                    firstIdx = i;
                }
            }

            isRep[firstIdx] = 1;
            const minDistToSelected = new Float64Array(nActive);
            for (let j = 0; j < nActive; j++) {
                minDistToSelected[j] = nhDist[firstIdx * nActive + j];
            }

            // 2. Añadir iterativamente la muestra más alejada (máximo min-NH) hasta cubrir K
            for (let step = 1; step < clampedQuota; step++) {
                let furthestIdx = -1;
                let maxDist = -1;
                for (let j = 0; j < nActive; j++) {
                    if (isRep[j]) continue;
                    if (minDistToSelected[j] > maxDist) {
                        maxDist = minDistToSelected[j];
                        furthestIdx = j;
                    }
                }
                if (furthestIdx === -1) break;
                isRep[furthestIdx] = 1;

                const rowOffset = furthestIdx * nActive;
                for (let j = 0; j < nActive; j++) {
                    if (isRep[j]) continue;
                    const d = nhDist[rowOffset + j];
                    if (d < minDistToSelected[j]) {
                        minDistToSelected[j] = d;
                    }
                }
            }
        }
    }

    // Asignar cada muestra redundante a su representante más cercano por NH
    const repIndices: number[] = [];
    for (let i = 0; i < nActive; i++) {
        if (isRep[i]) repIndices.push(i);
    }

    const nearestRepIdx = new Int32Array(nActive);
    const nhToRep = new Float64Array(nActive);
    const clusterSize = new Int32Array(nActive);

    for (let i = 0; i < nActive; i++) {
        if (isRep[i]) {
            nearestRepIdx[i] = i;
            nhToRep[i] = 0;
            clusterSize[i] += 1;
        } else {
            let bestRep = repIndices[0];
            let minD = Infinity;
            const rowOffset = i * nActive;
            for (let r = 0; r < repIndices.length; r++) {
                const candidateRep = repIndices[r];
                const d = nhDist[rowOffset + candidateRep];
                if (d < minD) {
                    minD = d;
                    bestRep = candidateRep;
                }
            }
            nearestRepIdx[i] = bestRep;
            nhToRep[i] = minD;
            clusterSize[bestRep] += 1;
        }
    }

    const activePosByOrigIdx = new Map<number, number>();
    space.activeIndices.forEach((origIdx, activePos) => {
        activePosByOrigIdx.set(origIdx, activePos);
    });

    let maxNhToRep = 0;
    let sumNhToRep = 0;
    let redundantCount = 0;

    const items: RedundancySampleItem[] = space.sampleIds.map((id, origIdx) => {
        const sc = space.scores[origIdx];
        const pc1 = sc[0] ?? 0;
        const pc2 = sc[1] ?? 0;
        const pc3 = sc[2] ?? 0;
        const isActive = space.sampleActive[origIdx];
        const activePos = activePosByOrigIdx.get(origIdx);

        if (!isActive || activePos === undefined) {
            return {
                id,
                pc1,
                pc2,
                pc3,
                gh: 0,
                analyticalValue: space.analyticalValues[origIdx],
                active: false,
                status: 'inactive',
                clusterSize: 0
            };
        }

        const repFlag = isRep[activePos] === 1;
        if (repFlag) {
            return {
                id,
                pc1,
                pc2,
                pc3,
                gh: Number(ghActive[activePos].toFixed(3)),
                analyticalValue: space.analyticalValues[origIdx],
                active: true,
                status: 'representative',
                nhToRepresentative: 0,
                nearestNeighborNh: Number((isFinite(nearestNeighborNh[activePos]) ? nearestNeighborNh[activePos] : 0).toFixed(3)),
                clusterSize: clusterSize[activePos]
            };
        }

        const repActivePos = nearestRepIdx[activePos];
        const repOrigIdx = space.activeIndices[repActivePos];
        const dist = nhToRep[activePos];
        if (dist > maxNhToRep) maxNhToRep = dist;
        sumNhToRep += dist;
        redundantCount++;

        return {
            id,
            pc1,
            pc2,
            pc3,
            gh: Number(ghActive[activePos].toFixed(3)),
            analyticalValue: space.analyticalValues[origIdx],
            active: true,
            status: 'redundant',
            representativeId: space.sampleIds[repOrigIdx],
            nhToRepresentative: Number(dist.toFixed(3)),
            nearestNeighborNh: Number((isFinite(nearestNeighborNh[activePos]) ? nearestNeighborNh[activePos] : 0).toFixed(3)),
            clusterSize: 0
        };
    });

    const representativeCount = repIndices.length;
    const reductionPct = nActive > 0 ? (redundantCount / nActive) * 100 : 0;
    const meanNhToRep = redundantCount > 0 ? sumNhToRep / redundantCount : 0;

    return {
        mode,
        nhThreshold,
        targetQuota: Math.max(1, Math.min(nActive, Math.round(targetQuota))),
        componentsUsed,
        maxAvailableComponents: space.maxComponents,
        varianceCapturedPct: Number((space.cumulativeVariance[componentsUsed - 1] ?? 0).toFixed(2)),
        varianceByComponent: space.varianceExplained,
        activeCount: nActive,
        representativeCount,
        redundantCount,
        reductionPct: Number(reductionPct.toFixed(1)),
        maxNhToRep: Number(maxNhToRep.toFixed(3)),
        meanNhToRep: Number(meanNhToRep.toFixed(3)),
        items
    };
}


/*
 * EdgePredict controller — runs locally inside openHAB JS Scripting.
 * Pipeline: cleaning -> normalization/features -> linear regression ->
 * forecast -> adaptive threshold/gain -> MQTT actuator command -> metrics.
 */

const { rules, triggers, items, log } = require('openhab');

const LOGGER = log('edgepredict.controller');
const WINDOW_SIZE = 40;
const FORECAST_HORIZON = 4;       // four simulator samples ahead
const INITIAL_THRESHOLD = 2.0;
const MIN_THRESHOLD = 0.5;
const MAX_THRESHOLD = 8.0;
const INITIAL_LEARNING_RATE = 0.08;
const MIN_LEARNING_RATE = 0.01;
const MAX_LEARNING_RATE = 0.30;
const MIN_GAIN = 0.005;
const MAX_GAIN = 0.08;

let samples = [];
let errors = [];
let previousPrediction = null;
let outlierCount = 0;
let pendingOutliers = [];
let modelVersion = 1;
let retrainingCount = 0;
let driftCounter = 0;
let adaptiveThreshold = INITIAL_THRESHOLD;
let learningRate = INITIAL_LEARNING_RATE;
let controllerGain = 0.025;
let minObserved = Infinity;
let maxObserved = -Infinity;

function stateNumber(name, fallback) {
  const raw = items.getItem(name).state;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function update(name, value) {
  items.getItem(name).postUpdate(String(value));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function linearRegression(points) {
  const n = points.length;
  if (n < 2) return { slope: 0, intercept: points.length ? points[0].y : 0 };
  const meanX = points.reduce((s, p) => s + p.x, 0) / n;
  const meanY = points.reduce((s, p) => s + p.y, 0) / n;
  let numerator = 0;
  let denominator = 0;
  for (const p of points) {
    numerator += (p.x - meanX) * (p.y - meanY);
    denominator += (p.x - meanX) ** 2;
  }
  const slope = denominator === 0 ? 0 : numerator / denominator;
  return { slope, intercept: meanY - slope * meanX };
}

function publishMetrics(actual, prediction) {
  const error = Math.abs(actual - prediction);
  errors.push({ error, squared: error * error });
  if (errors.length > WINDOW_SIZE) errors.shift();

  const mae = errors.reduce((s, e) => s + e.error, 0) / errors.length;
  const rmse = Math.sqrt(errors.reduce((s, e) => s + e.squared, 0) / errors.length);

  update('PredictionError', error.toFixed(4));
  update('MAE', mae.toFixed(4));
  update('RMSE', rmse.toFixed(4));
  return { error, mae, rmse };
}

function handleProcessSample() {
  const value = stateNumber('ProcessValue', NaN);
  const target = stateNumber('TargetValue', 50);

  if (!Number.isFinite(value) || !Number.isFinite(target)) {
    LOGGER.warn('Skipped invalid sensor sample');
    return;
  }

  // 1) Data cleaning: reject non-finite and physically implausible values.
  if (value < -1000 || value > 1000) {
    outlierCount++;
    update('OutlierCount', outlierCount);
    update('AnomalyStatus', 'rejected: range');
    return;
  }

   // 2) Robust outlier removal with persistent-shift detection.
  if (samples.length >= 7) {
    const recent = samples.slice(-15).map(p => p.y);
    const med = median(recent);
    const mad = median(recent.map(v => Math.abs(v - med)));
    const robustScale = Math.max(1.4826 * mad, 0.15);

    if (Math.abs(value - med) > 4 * robustScale) {
      pendingOutliers.push(value);

      if (
        pendingOutliers.length > 1 &&
        Math.abs(value - pendingOutliers[pendingOutliers.length - 2]) > 2.0
      ) {
        pendingOutliers = [value];
      }

      if (pendingOutliers.length < 3) {
        outlierCount++;
        update('OutlierCount', outlierCount);
        update('AnomalyStatus', 'outlier rejected');
        LOGGER.info(`Outlier rejected: ${value.toFixed(2)} (median ${med.toFixed(2)})`);
        return;
      }

      LOGGER.warn(`Persistent process shift detected at ${value.toFixed(2)}; resetting training window`);

      samples = [];
      previousPrediction = null;
      minObserved = Infinity;
      maxObserved = -Infinity;
      pendingOutliers = [];
    } else {
      pendingOutliers = [];
    }
  }

  update('AnomalyStatus', 'normal');
  minObserved = Math.min(minObserved, value);
  maxObserved = Math.max(maxObserved, value);

  // 3) Evaluate the last forecast against the newly arrived actual value.
  let metrics = null;
  if (previousPrediction !== null) {
    metrics = publishMetrics(value, previousPrediction);
  }

  samples.push({ x: samples.length ? samples[samples.length - 1].x + 1 : 0, y: value });
  if (samples.length > WINDOW_SIZE) samples.shift();
  update('TrainingSamples', samples.length);

  // 4) Feature extraction: moving mean, trend and min-max normalization.
  const mean = samples.reduce((sum, p) => sum + p.y, 0) / samples.length;
  const regression = linearRegression(samples);
  const span = Math.max(maxObserved - minObserved, 1.0);
  const normalized = clamp((value - minObserved) / span, 0, 1);

  update('NormalizedValue', normalized.toFixed(4));
  update('ProcessMean', mean.toFixed(3));
  update('ProcessTrend', regression.slope.toFixed(5));

  // 5) Local ML inference: least-squares linear regression forecast.
  const lastX = samples[samples.length - 1].x;
  let predicted = regression.intercept + regression.slope * (lastX + FORECAST_HORIZON);
  // Blend the trend forecast with the current value to limit unstable extrapolation.
  predicted = 0.65 * predicted + 0.35 * value;
  update('Prediction', predicted.toFixed(3));
  previousPrediction = predicted;

  // 6) Self-tuning: adapt error threshold, learning rate and controller gain.
  if (metrics) {
    if (metrics.error > adaptiveThreshold) {
      driftCounter++;
      learningRate = clamp(learningRate + 0.015, MIN_LEARNING_RATE, MAX_LEARNING_RATE);
      controllerGain = clamp(controllerGain - 0.001, MIN_GAIN, MAX_GAIN);
    } else {
      driftCounter = Math.max(0, driftCounter - 1);
      learningRate = clamp(learningRate * 0.995, MIN_LEARNING_RATE, MAX_LEARNING_RATE);
      controllerGain = clamp(controllerGain + 0.0002, MIN_GAIN, MAX_GAIN);
    }

    adaptiveThreshold = clamp(
      0.75 * adaptiveThreshold + 0.25 * Math.max(MIN_THRESHOLD, metrics.mae * 2.5),
      MIN_THRESHOLD,
      MAX_THRESHOLD
    );

    // Model retraining trigger: persistent high error / concept drift.
    if (driftCounter >= 5 && samples.length >= 10) {
      modelVersion++;
      retrainingCount++;
      driftCounter = 0;
      LOGGER.warn(`Model retraining trigger: version ${modelVersion}, MAE ${metrics.mae.toFixed(3)}`);
    }
  }

  update('AdaptiveThreshold', adaptiveThreshold.toFixed(3));
  update('LearningRate', learningRate.toFixed(3));
  update('ControllerGain', controllerGain.toFixed(4));
  update('ModelVersion', modelVersion);
  update('RetrainingCount', retrainingCount);

  // 7) Predictive control: act on the forecast, not only the current reading.
  // Normalized actuator command is limited to [-1, +1].
  const control = clamp((target - predicted) * controllerGain, -1, 1);
  items.getItem('ControlOutput').sendCommand(control.toFixed(3));
  update('ControllerMode', Math.abs(target - predicted) < adaptiveThreshold
    ? 'predictive hold'
    : 'anticipatory correction');

  LOGGER.info(
    `value=${value.toFixed(2)} prediction=${predicted.toFixed(2)} ` +
    `target=${target.toFixed(2)} control=${control.toFixed(3)} ` +
    `MAE=${metrics ? metrics.mae.toFixed(3) : 'warming-up'}`
  );
}

rules.JSRule({
  name: 'EdgePredict - preprocessing, inference and adaptive control',
  description: 'Local preprocessing, linear regression inference, self-tuning and predictive feedback',
  triggers: [triggers.ItemStateChangeTrigger('ProcessValue')],
  execute: () => {
    try {
      handleProcessSample();
    } catch (err) {
      LOGGER.error(`Controller execution failed: ${err}`);
      update('AnomalyStatus', 'controller error');
    }
  }
});

rules.JSRule({
  name: 'EdgePredict - initialize local parameters',
  description: 'Initialize controller parameters on startup',
  triggers: [triggers.SystemStartlevelTrigger(100)],
  execute: () => {
    update('AdaptiveThreshold', adaptiveThreshold);
    update('LearningRate', learningRate);
    update('ControllerGain', controllerGain);
    update('ModelVersion', modelVersion);
    update('RetrainingCount', retrainingCount);
    update('OutlierCount', outlierCount);
    update('ControllerMode', 'initializing');
    update('AnomalyStatus', 'waiting for data');
    LOGGER.info('EdgePredict controller initialized');
  }
});

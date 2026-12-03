import fs from 'node:fs';
import path from 'node:path';

export function stateRoot() {
  return process.env.STATE_ROOT || '/app/onlineProject_state';
}

export function layersRoot() {
  return process.env.LAYERS_ROOT || '/app/onlineProject/layers';
}

export function runtimeDir() {
  const d = path.join(stateRoot(), 'runtime');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function logsDir() {
  const d = path.join(stateRoot(), 'logs');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function reqLogsDir() {
  const d = path.join(stateRoot(), 'reqLogs');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function layerDir(layerId) {
  return path.join(layersRoot(), String(layerId));
}

export function ensureLayersRoot() {
  const d = layersRoot();
  fs.mkdirSync(d, { recursive: true });
  return d;
}

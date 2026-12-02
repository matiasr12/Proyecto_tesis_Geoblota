'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Puente entre el formulario y la app: el HTML solo puede cargar y guardar.
contextBridge.exposeInMainWorld('equipoAPI', {
  guardar: (data) => ipcRenderer.invoke('guardar-equipo-info', data),
  cargar: () => ipcRenderer.invoke('cargar-equipo-info'),
});

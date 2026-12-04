'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Puente entre la ventana de solicitud y la app (igual que registerPreload.js).
contextBridge.exposeInMainWorld('solicitudAPI', {
  misDatos: () => ipcRenderer.invoke('mis-datos'),
  enviar: (solicitud) => ipcRenderer.invoke('enviar-solicitud', solicitud),
});

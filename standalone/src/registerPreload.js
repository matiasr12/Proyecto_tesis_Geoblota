'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Puente entre el formulario y la app: el HTML no puede tocar archivos ni
// internet directamente, solo puede usar estas funciones.
contextBridge.exposeInMainWorld('equipoAPI', {
  guardar: (data) => ipcRenderer.invoke('guardar-equipo-info', data),
  cargar: () => ipcRenderer.invoke('cargar-equipo-info'),
  listarAreas: () => ipcRenderer.invoke('listar-areas'),
  listarTurnos: () => ipcRenderer.invoke('listar-turnos'),
  ubicacionBloqueada: () => ipcRenderer.invoke('ubicacion-bloqueada'),
  abrirUbicacion: () => ipcRenderer.invoke('abrir-ubicacion'),
});

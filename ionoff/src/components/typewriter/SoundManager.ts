export class SoundManager {
  private audioContext: AudioContext | null = null;
  private typewriterSound: AudioBuffer | null = null;
  private isInitialized = false;

  constructor() {
    this.init();
  }

  private async init() {
    try {
      this.audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
      
      const buffer = this.createTypewriterSound();
      this.typewriterSound = buffer;
      this.isInitialized = true;
    } catch (error) {
      console.warn('Web Audio API not supported, falling back to no sound');
      this.isInitialized = false;
    }
  }

  private createTypewriterSound(): AudioBuffer {
    if (!this.audioContext) {
      throw new Error('AudioContext not initialized');
    }

    const sampleRate = this.audioContext.sampleRate;
    const duration = 0.05;
    const buffer = this.audioContext.createBuffer(1, duration * sampleRate, sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < buffer.length; i++) {
      const t = i / sampleRate;
      const click = Math.sin(2 * Math.PI * 2000 * t) * Math.exp(-t * 100);
      const clack = Math.sin(2 * Math.PI * 800 * t) * Math.exp(-t * 50);
      data[i] = (click + clack) * 0.3;
    }

    return buffer;
  }

  async playTypewriterSound() {
    if (!this.isInitialized || !this.audioContext || !this.typewriterSound) {
      return;
    }

    try {
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      const source = this.audioContext.createBufferSource();
      source.buffer = this.typewriterSound;
      
      const gainNode = this.audioContext.createGain();
      gainNode.gain.value = 0.3;
      
      source.connect(gainNode);
      gainNode.connect(this.audioContext.destination);
      
      source.start(0);
    } catch (error) {
      console.warn('Could not play typewriter sound:', error);
    }
  }
}

export const soundManager = new SoundManager();

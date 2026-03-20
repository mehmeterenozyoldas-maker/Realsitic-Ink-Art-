/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import p5 from 'p5';
import * as Tone from 'tone';

declare global {
  interface Window {
    Hands: any;
    Camera: any;
    handResults: any;
  }
}

const vertShader = `
attribute vec3 aPosition;
attribute vec2 aTexCoord;
varying vec2 vTexCoord;
void main() {
    vTexCoord = aTexCoord;
    vec4 positionVec4 = vec4(aPosition, 1.0);
    positionVec4.xy = positionVec4.xy * 2.0 - 1.0;
    gl_Position = positionVec4;
}
`;

const fragShader = `
precision highp float;
varying vec2 vTexCoord;
uniform sampler2D u_buffer;
uniform float u_time;
uniform vec2 u_resolution;

// Fast random
float random(vec2 st) { return fract(sin(dot(st.xy, vec2(12.9898,78.233))) * 43758.5453123); }

// 2D Noise
float noise(vec2 st) {
    vec2 i = floor(st); vec2 f = fract(st);
    float a = random(i); float b = random(i + vec2(1.0, 0.0));
    float c = random(i + vec2(0.0, 1.0)); float d = random(i + vec2(1.0, 1.0));
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(a, b, u.x) + (c - a)* u.y * (1.0 - u.x) + (d - b) * u.x * u.y;
}

// Optimized 3-octave FBM for organic warp
float fbm3(vec2 st) {
    float value = 0.0; float amplitude = 0.5;
    for (int i = 0; i < 3; i++) {
        value += amplitude * noise(st); st *= 2.0; amplitude *= 0.5;
    }
    return value;
}

void main() {
    vec2 uv = vTexCoord;
    uv.y = 1.0 - uv.y; // Flip Y for WebGL texture orientation

    // 1. Paper texture (Detailed grain and unevenness)
    vec3 baseColor = vec3(0.04, 0.04, 0.045);
    float unevenness = fbm3(uv * 3.0) * 0.02;
    vec3 paperColor = baseColor + vec3(unevenness);
    
    // 2 octaves of high-frequency noise for tactile grain
    float paperGrain = noise(uv * 250.0) * 0.03 + noise(uv * 500.0) * 0.015;
    paperColor += vec3(paperGrain);
    
    // Subtle vignette
    float dist = distance(uv, vec2(0.5));
    paperColor -= vec3(dist * 0.04);

    // 2. Organic Ink Bleed (Domain Warping)
    // We use fbm3 to distort the UVs before sampling the buffer, creating fluid swirls
    vec2 q = vec2(fbm3(uv * 4.0 + u_time * 0.1), fbm3(uv * 4.0 - u_time * 0.1));
    vec2 r = vec2(fbm3(uv * 6.0 + q * 2.0 + u_time * 0.15), fbm3(uv * 6.0 - q * 2.0 - u_time * 0.15));
    vec2 warp = r * 0.08; // Warp strength
    
    // Sample the blurred particle buffer with warped UVs
    float inkIntensity = texture2D(u_buffer, uv + warp).r;

    // 3. Thresholding (Metaball effect)
    float threshold = 0.25;
    float smoothAlpha = smoothstep(threshold - 0.1, threshold + 0.1, inkIntensity);

    // 4. Glowing ink color (Optimized: reuse 'r' for color variation instead of more FBM calls)
    vec3 inkColor = vec3(0.91, 0.89, 0.85); // Light vellum hue
    inkColor += vec3(r.x, r.y, r.x * r.y) * 0.3; // Subtle chromatic variation based on flow

    vec3 finalColor = mix(paperColor, inkColor, smoothAlpha);
    gl_FragColor = vec4(finalColor, 1.0);
}
`;

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [cvStatus, setCvStatus] = useState('OFFLINE');

  // Audio refs
  const synthRef = useRef<Tone.PolySynth | null>(null);
  const filterRef = useRef<Tone.Filter | null>(null);
  const droneRef = useRef<Tone.Oscillator | null>(null);

  const initAudio = async () => {
    await Tone.start();
    if (!filterRef.current) {
      filterRef.current = new Tone.Filter(400, "lowpass").toDestination();
      const reverb = new Tone.Reverb(4).connect(filterRef.current);
      
      droneRef.current = new Tone.Oscillator("C2", "sine").connect(reverb).start();
      droneRef.current.volume.value = -10;
      
      synthRef.current = new Tone.PolySynth(Tone.FMSynth).connect(reverb);
      synthRef.current.volume.value = -15;
    }
    Tone.Destination.mute = false;
  };

  useEffect(() => {
    if (!containerRef.current || !videoRef.current) return;

    // Intercept MediaPipe's internal GL context warnings to keep console clean
    const originalWarn = console.warn;
    const originalLog = console.log;
    const originalInfo = console.info;
    
    const filterMediaPipeLogs = (args: any[], originalFn: Function) => {
      if (typeof args[0] === 'string' && (args[0].includes('gl_context') || args[0].includes('OpenGL'))) return;
      originalFn.apply(console, args);
    };

    console.warn = (...args) => filterMediaPipeLogs(args, originalWarn);
    console.log = (...args) => filterMediaPipeLogs(args, originalLog);
    console.info = (...args) => filterMediaPipeLogs(args, originalInfo);
    
    let camera: any;
    let p5Instance: p5;

    const init = async () => {
      // 1. Initialize MediaPipe
      const hands = new window.Hands({locateFile: (file: string) => {
        return `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`;
      }});
      
      hands.setOptions({
        maxNumHands: 2,
        modelComplexity: 1,
        minDetectionConfidence: 0.5,
        minTrackingConfidence: 0.5
      });
      
      hands.onResults((results: any) => {
        window.handResults = results;
        setCvStatus((prev) => {
          if (prev !== 'ACTIVE') {
            setIsLoaded(true);
            return 'ACTIVE';
          }
          return prev;
        });
      });
      
      camera = new window.Camera(videoRef.current, {
        onFrame: async () => {
          if (videoRef.current) {
            await hands.send({image: videoRef.current});
          }
        },
        width: 640,
        height: 480
      });
      camera.start();

      // 2. Initialize p5
      let myShader: p5.Shader;
      let pg: p5.Graphics;
      
      let prevPositions = new Map<number, {x: number, y: number, vel: number}>();
      let kinematicEnergy = 0;
      let arousal = 0;
      let valence = 0;
      const history: number[] = [];

      const sketch = (p: p5) => {
        p.setup = () => {
          p.createCanvas(p.windowWidth, p.windowHeight, p.WEBGL);
          pg = p.createGraphics(p.windowWidth, p.windowHeight);
          myShader = p.createShader(vertShader, fragShader);
          p.noStroke();
          pg.noStroke();
          pg.background(0);
        };

        p.draw = () => {
          // Fade out offscreen buffer
          pg.fill(0, 10);
          pg.rect(0, 0, pg.width, pg.height);

          let currentEnergy = 0;
          let currentValence = 0;

          if (window.handResults && window.handResults.multiHandLandmarks && window.handResults.multiHandLandmarks.length > 0) {
            for (let h = 0; h < window.handResults.multiHandLandmarks.length; h++) {
              const landmarks = window.handResults.multiHandLandmarks[h];
              // Index finger tip
              const pt = landmarks[8];
              // Mirror X axis to match webcam
              const x = (1 - pt.x) * p.width;
              const y = pt.y * p.height;

              const prev = prevPositions.get(h) || { x, y, vel: 0 };
              
              // Kinematics
              const vx = x - prev.x;
              const vy = y - prev.y;
              const velocity = Math.sqrt(vx*vx + vy*vy);
              const acceleration = Math.abs(velocity - prev.vel);
              
              // Interpolate for smooth trails (fills gaps if hand moves fast)
              const steps = Math.max(1, Math.floor(velocity / 5)); // Increased resolution
              
              // Velocity-Responsive Stroke Dynamics
              // Slower = thicker (up to 80), Faster = thinner (down to 15)
              const targetRadius = p.map(velocity, 0, 100, 80, 15, true);
              // Slower = softer/more opaque pool, Faster = drier/less opaque but intense core
              const coreOpacity = p.map(velocity, 0, 100, 30, 60, true); 
              const edgeOpacity = p.map(velocity, 0, 100, 10, 0, true);

              for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                let interpX = prev.x + vx * t;
                let interpY = prev.y + vy * t;
                
                // Organic Brush Jitter (Perlin Noise)
                const noiseX = p.noise(interpX * 0.005, p.millis() * 0.001, h) - 0.5;
                const noiseY = p.noise(interpY * 0.005, p.millis() * 0.001, h + 10) - 0.5;
                const jitter = p.map(velocity, 0, 50, 1, 8, true);
                interpX += noiseX * jitter;
                interpY += noiseY * jitter;

                // Draw main soft brush (Bristle/Dot pattern)
                const numBristles = Math.floor(p.map(velocity, 0, 100, 45, 10, true));
                for(let b = 0; b < numBristles; b++) {
                  const angle = Math.random() * Math.PI * 2;
                  // Bias dots towards the center of the stroke
                  const rDist = Math.pow(Math.random(), 1.5) * (targetRadius * 0.5); 
                  const bristleX = interpX + Math.cos(angle) * rDist;
                  const bristleY = interpY + Math.sin(angle) * rDist;
                  
                  // Size and opacity vary based on velocity and distance from center
                  const distFactor = 1.0 - (rDist / (targetRadius * 0.5)) * 0.5;
                  const dotSize = p.map(velocity, 0, 100, 5, 1.5, true) * distFactor;
                  const dotAlpha = p.map(velocity, 0, 100, 80, 20, true) * distFactor;
                  
                  pg.fill(255, dotAlpha);
                  pg.circle(bristleX, bristleY, dotSize);
                }

                // Advanced Particle Scattering & Velocity-Based Splatter
                // Trigger splatter on high velocity or high acceleration (flicks)
                if ((velocity > 20 || acceleration > 10) && Math.random() > 0.4) {
                  // Denser splatters on high acceleration
                  const maxSplats = p.map(acceleration, 0, 50, 1, 15, true);
                  const numSplats = Math.floor(Math.random() * maxSplats) + (acceleration > 15 ? 3 : 0);
                  
                  for(let s = 0; s < numSplats; s++) {
                    // Mass/Size Correlation
                    const splatSize = Math.random() * 4 + 0.5;
                    const mass = splatSize; // Heavier droplets are larger
                    
                    // Nuanced Velocity Injection
                    const moveAngle = Math.atan2(vy, vx);
                    const spreadAngle = moveAngle + (Math.random() - 0.5) * 2.0; // Wider cone for chaos
                    
                    // Base speed from hand, plus random burst jitter
                    const speed = (velocity * 0.2 + acceleration * 1.5) * (Math.random() * 0.6 + 0.4);
                    let dropVx = Math.cos(spreadAngle) * speed;
                    let dropVy = Math.sin(spreadAngle) * speed;
                    
                    // Decaying Spread Model (Air resistance based on mass)
                    // Smaller droplets (less mass) have a lower decay multiplier (slow down faster)
                    const decay = p.map(mass, 0.5, 4.5, 0.65, 0.92); 
                    
                    let dropX = interpX;
                    let dropY = interpY;
                    
                    // Simulate droplet path instantly to create a physical streak
                    const pathSteps = Math.floor(Math.random() * 8 + 4);
                    for(let step = 0; step < pathSteps; step++) {
                      dropX += dropVx;
                      dropY += dropVy;
                      dropVx *= decay;
                      dropVy *= decay;
                      
                      const stepAlpha = p.map(step, 0, pathSteps, Math.random() * 60 + 40, 0);
                      const stepSize = p.map(step, 0, pathSteps, splatSize, splatSize * 0.2);
                      
                      pg.fill(255, stepAlpha);
                      pg.push();
                      pg.translate(dropX, dropY);
                      pg.rotate(Math.atan2(dropVy, dropVx));
                      // Stretched droplet along its velocity vector
                      pg.ellipse(0, 0, stepSize * (1 + Math.abs(dropVx + dropVy) * 0.1), stepSize);
                      pg.pop();
                      
                      // Stop simulating if it has lost momentum
                      if (Math.abs(dropVx) < 0.5 && Math.abs(dropVy) < 0.5) break;
                    }
                  }
                }
              }

              currentEnergy += Math.min((velocity * velocity) * 0.05, 100);
              currentValence += (1 - pt.y) * 2 - 1; // -1 to 1

              prevPositions.set(h, { x, y, vel: velocity });
            }
            
            // Average valence if multiple hands
            currentValence /= window.handResults.multiHandLandmarks.length;
          }

          // Smooth kinematics
          kinematicEnergy = kinematicEnergy * 0.9 + currentEnergy * 0.1;
          arousal = (kinematicEnergy / 100) * 2 - 1;
          valence = valence * 0.95 + currentValence * 0.05;

          // Update DOM
          const kinEl = document.getElementById('kinematic-val');
          if (kinEl) kinEl.innerText = `${kinematicEnergy.toFixed(2)} j/s`;
          
          const aroEl = document.getElementById('arousal-val');
          if (aroEl) aroEl.innerText = arousal.toFixed(2);
          
          const valEl = document.getElementById('valence-val');
          if (valEl) valEl.innerText = valence.toFixed(2);

          // Update Graph
          history.push(kinematicEnergy);
          if (history.length > 100) history.shift();
          
          const canvas = document.getElementById('graph-canvas') as HTMLCanvasElement;
          if (canvas) {
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
              ctx.lineWidth = 1;
              ctx.beginPath();
              for (let i = 0; i < history.length; i++) {
                const hx = (i / 100) * canvas.width;
                const hy = canvas.height - (history[i] / 100) * canvas.height;
                if (i === 0) ctx.moveTo(hx, hy);
                else ctx.lineTo(hx, hy);
              }
              ctx.stroke();
            }
          }

          // Update Audio
          if (filterRef.current && !Tone.Destination.mute) {
            const freq = p.map(kinematicEnergy, 0, 100, 200, 5000, true);
            filterRef.current.frequency.rampTo(freq, 0.1);
            
            if (synthRef.current && kinematicEnergy > 50 && Math.random() > 0.9) {
              // Trigger random notes based on valence
              const notes = valence > 0 ? ["C4", "E4", "G4", "B4"] : ["C3", "Eb3", "G3", "Bb3"];
              const note = notes[Math.floor(Math.random() * notes.length)];
              synthRef.current.triggerAttackRelease(note, "8n");
            }
          }

          // Render Shader
          p.shader(myShader);
          myShader.setUniform('u_buffer', pg);
          myShader.setUniform('u_time', p.millis() / 1000.0);
          myShader.setUniform('u_resolution', [p.width, p.height]);
          p.rect(-p.width/2, -p.height/2, p.width, p.height);
        };

        p.windowResized = () => {
          p.resizeCanvas(p.windowWidth, p.windowHeight);
          pg = p.createGraphics(p.windowWidth, p.windowHeight);
          pg.noStroke();
          pg.background(0);
        };
      };

      p5Instance = new p5(sketch, containerRef.current);
    };

    // Small delay to ensure scripts are loaded if they were just injected
    const timer = setTimeout(() => {
      if (window.Hands && window.Camera) {
        init();
      } else {
        // Fallback polling
        const interval = setInterval(() => {
          if (window.Hands && window.Camera) {
            clearInterval(interval);
            init();
          }
        }, 500);
      }
    }, 100);

    return () => {
      clearTimeout(timer);
      if (p5Instance) p5Instance.remove();
      if (camera) camera.stop();
    };
  }, []);

  return (
    <div className="antialiased w-full h-full overflow-hidden bg-[#0a0a0b] text-[#e8e4d9] font-sans">
      
      {/* Hidden Video for MediaPipe */}
      <video ref={videoRef} className="hidden" playsInline></video>
      
      {/* p5 Canvas Container */}
      <div ref={containerRef} className="absolute inset-0 z-0 pointer-events-none"></div>

      {/* Initialization Screen */}
      <div id="loader" className={`absolute inset-0 flex flex-col items-center justify-center transition-opacity duration-1000 bg-[#0a0a0b] z-50 ${isLoaded ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
          <div className="spinner mb-8"></div>
          <h1 className="text-2xl md:text-4xl font-light tracking-[0.5em] text-[#e8e4d9] text-center uppercase">Affective Materiality</h1>
          <p className="text-[10px] md:text-xs text-gray-500 mt-4 tracking-[0.3em] font-mono uppercase">Initializing GLSL Fluid Dynamics & Kinematic Analysis</p>
      </div>

      {/* Telemetry & HUD Layer */}
      <div id="telemetry-layer" className="absolute inset-0 z-10 pointer-events-none flex flex-col justify-between p-4 md:p-8">
          {/* Top HUD */}
          <div className="flex justify-between items-start">
              <div className="bg-[#0a0a0b]/60 backdrop-blur-md border border-white/10 rounded p-5 w-72 md:w-80 flex flex-col gap-4 pointer-events-auto">
                  <div>
                      <h2 className="text-xs font-bold tracking-widest text-[#e8e4d9] uppercase">Research Archive 04</h2>
                      <p className="text-[9px] text-gray-400 font-mono mt-1 uppercase">Affective Agency via Digital Ink</p>
                  </div>
                  
                  <div className="border-t border-white/10 pt-3">
                      <div className="flex justify-between text-[9px] font-mono text-gray-400 mb-1">
                          <span>KINEMATIC ENERGY</span>
                          <span id="kinematic-val">0.00 j/s</span>
                      </div>
                      <canvas id="graph-canvas" width={300} height={40} className="w-full h-[40px] mt-2 border-b border-white/20"></canvas>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-[9px] font-mono text-gray-400">
                      <div className="bg-white/5 p-2 rounded">
                          <span className="block text-gray-500 mb-1">AROUSAL (SYS)</span>
                          <span id="arousal-val" className="text-[#e8e4d9]">0.00</span>
                      </div>
                      <div className="bg-white/5 p-2 rounded">
                          <span className="block text-gray-500 mb-1">VALENCE (SYS)</span>
                          <span id="valence-val" className="text-[#e8e4d9]">0.00</span>
                      </div>
                  </div>
              </div>

              {/* System Status */}
              <div className="bg-[#0a0a0b]/60 backdrop-blur-md border border-white/10 rounded p-4 flex flex-col items-end gap-2 text-[9px] font-mono pointer-events-auto">
                  <div className="flex items-center gap-2">
                      <span className="text-gray-500">CV TRACKING</span>
                      <span id="cv-status" className={cvStatus === 'ACTIVE' ? 'text-green-400' : 'text-red-400'}>{cvStatus}</span>
                  </div>
                  <div className="flex items-center gap-2">
                      <span className="text-gray-500">GLSL SHADER</span>
                      <span className="text-green-400">ACTIVE</span>
                  </div>
              </div>
          </div>

          {/* Bottom Controls */}
          <div className="flex justify-between items-end">
              <div className="bg-[#0a0a0b]/60 backdrop-blur-md border border-white/10 rounded p-4 w-64 flex flex-col gap-3 pointer-events-auto">
                  <label className="flex items-center justify-between cursor-pointer group">
                      <span className="text-[10px] font-mono tracking-wide text-gray-400 group-hover:text-[#e8e4d9] transition-colors">Physical Audio Model</span>
                      <div className="relative inline-block w-8 align-middle select-none">
                          <input 
                            type="checkbox" 
                            className="toggle-checkbox absolute block w-4 h-4 rounded-full bg-[#0a0a0b] border border-gray-600 appearance-none cursor-pointer transition-all duration-300 z-10"
                            checked={audioEnabled}
                            onChange={(e) => {
                              setAudioEnabled(e.target.checked);
                              if (e.target.checked) {
                                initAudio();
                              } else {
                                Tone.Destination.mute = true;
                              }
                            }}
                          />
                          <label className="toggle-label block overflow-hidden h-4 rounded-full bg-gray-800 cursor-pointer transition-colors duration-300"></label>
                      </div>
                  </label>
              </div>
              <div className="text-[9px] text-gray-600 font-mono">[ SPATIAL COMPUTING LAB ]</div>
          </div>
      </div>
    </div>
  );
}

import * as THREE from 'three';

export function createVelaPulsar({ scene, renderer, ASSET_BASE, isLowTier, raDecToICRFVector }) {

    // Pulsar Animation Core
    const NEBULA_CENTER = getVelaPulsarPosition();

    let neutronStarCore = null;
    let neutronCoreLight = null;
    const NEUTRON_CORE_RADIUS = 25;
    const PULSAR_ROTATION_SPEED = { realistic: Math.PI * 30 };
    let currentRotationSpeed = PULSAR_ROTATION_SPEED.realistic;

    let magneticBeam = null;
    const BEAM_TILT_ANGLE = Math.PI / 180;
    const BEAM_LENGTH = 2000;
    const BEAM_RADIUS = 4;

    let particleJets = null;
    const PARTICLE_COUNT = isLowTier ? 1000 : 3000;
    const PARTICLE_SPEED = 150;
    const PARTICLE_SIZE_MIN = 1.5;
    const PARTICLE_SIZE_MAX = 4.0;

    let ambientDust = null;
    const DUST_COUNT = isLowTier ? 250 : 800;
    const DUST_RANGE = 300;
    const DUST_DRIFT_SPEED = 180;
    const DUST_SIZE_MIN = 2.8;
    const DUST_SIZE_MAX = 4.5;
    let sharedParticleTexture = null;

    function getVelaPulsarPosition() {
        const raDeg = 128.83608;
        const decDeg = -45.17645
        const PULSAR_DISTANCE = 50000;

        const pulsarICRF = raDecToICRFVector(raDeg, decDeg);

        const x = pulsarICRF.x * PULSAR_DISTANCE;
        const y = pulsarICRF.z * PULSAR_DISTANCE;
        const z = pulsarICRF.y * PULSAR_DISTANCE;

        return new THREE.Vector3(x, y, z);
    }

    function createNeutronStarCore() {
        const coreGeometry = new THREE.SphereGeometry(
            NEUTRON_CORE_RADIUS,
            isLowTier ? 48 : 128,
            isLowTier ? 48 : 128
        );

        const textureLoader = new THREE.TextureLoader();

        const coreMaterial = new THREE.MeshBasicMaterial({
            map: null,
            color: 0xffffff,
            transparent: false,
            toneMapped: true
        });

        textureLoader.load(
            `${ASSET_BASE}/textures/neutron_star.png`,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
                coreMaterial.map = texture;

                coreMaterial.needsUpdate = true;
            },
            undefined,
            (err) => {
                console.warn('❌ Neutron star texture missing, using blue color');
                coreMaterial.color.setHex(0x00ccff);
            }
        );

        neutronStarCore = new THREE.Mesh(coreGeometry, coreMaterial);

        neutronStarCore.position.copy(NEBULA_CENTER);

        neutronStarCore.visible = false;

        scene.add(neutronStarCore);

        neutronCoreLight = new THREE.PointLight(
            0x88ccff,
            2.5,
            500,
            2
        );

        neutronCoreLight.position.copy(NEBULA_CENTER);
        neutronCoreLight.visible = false;
        scene.add(neutronCoreLight);
    }

    function createMagneticBeam() {
        const beamGeometry = new THREE.CylinderGeometry(
            BEAM_RADIUS,
            BEAM_RADIUS,
            BEAM_LENGTH,
            32,
            1,
            true
        );

        const beamMaterial = new THREE.MeshBasicMaterial({
            color: 0xaaeeff,
            transparent: true,
            opacity: 0.6,
            side: THREE.DoubleSide,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });

        magneticBeam = new THREE.Mesh(beamGeometry, beamMaterial);

        magneticBeam.position.copy(NEBULA_CENTER);

        magneticBeam.rotation.z = BEAM_TILT_ANGLE;

        magneticBeam.visible = false;

        scene.add(magneticBeam);
    }

    function createParticleJets() {
        const positions = [];
        const velocities = [];
        const sizes = [];
        const opacities = [];

        for (let i = 0; i < PARTICLE_COUNT; i++) {
            const isNorthJet = i < PARTICLE_COUNT / 2;

            let y;
            if (isNorthJet) {
                y = Math.random() * (BEAM_LENGTH / 2);
            } else {
                y = -Math.random() * (BEAM_LENGTH / 2);
            }

            const angle = Math.random() * Math.PI * 2;
            const radius = Math.random() * BEAM_RADIUS * 0.8;
            const x = Math.cos(angle) * radius;
            const z = Math.sin(angle) * radius;

            positions.push(x, y, z);

            const spreadSpeed = 5;
            const flowDirection = isNorthJet ? 1 : -1;

            velocities.push(
                Math.cos(angle) * spreadSpeed,
                PARTICLE_SPEED * flowDirection,
                Math.sin(angle) * spreadSpeed
            );

            const size = PARTICLE_SIZE_MIN + Math.random() * (PARTICLE_SIZE_MAX - PARTICLE_SIZE_MIN);
            sizes.push(size);

            const opacity = 0.3 + Math.random() * 0.5;
            opacities.push(opacity);
        }

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute('velocity', new THREE.Float32BufferAttribute(velocities, 3));
        geometry.setAttribute('size', new THREE.Float32BufferAttribute(sizes, 1));
        geometry.setAttribute('opacity', new THREE.Float32BufferAttribute(opacities, 1));

        const material = new THREE.PointsMaterial({
            color: 0xaaeeff,
            size: 3,
            transparent: true,
            opacity: 0.7,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            sizeAttenuation: true,
            map: sharedParticleTexture
        });

        particleJets = new THREE.Points(geometry, material);

        particleJets.position.copy(NEBULA_CENTER);

        particleJets.rotation.z = BEAM_TILT_ANGLE;

        particleJets.visible = false;

        scene.add(particleJets);
    }

    function createParticleTexture() {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext('2d');

        const gradient = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
        gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
        gradient.addColorStop(0.3, 'rgba(170, 238, 255, 0.8)');
        gradient.addColorStop(0.6, 'rgba(170, 238, 255, 0.3)');
        gradient.addColorStop(1, 'rgba(170, 238, 255, 0)');

        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, 32, 32);

        const texture = new THREE.CanvasTexture(canvas);
        return texture;
    }

    function createAmbientDust() {
        const positions = [];
        const velocities = [];
        const sizes = [];
        const opacities = [];

        for (let i = 0; i < DUST_COUNT; i++) {
            const theta = Math.random() * Math.PI * 2;
            const phi = Math.acos(2 * Math.random() - 1);
            const radius = Math.random() * DUST_RANGE;

            const x = radius * Math.sin(phi) * Math.cos(theta);
            const y = radius * Math.sin(phi) * Math.sin(theta);
            const z = radius * Math.cos(phi);

            positions.push(x, y, z);

            const vx = (Math.random() - 0.5) * DUST_DRIFT_SPEED;
            const vy = (Math.random() - 0.5) * DUST_DRIFT_SPEED;
            const vz = (Math.random() - 0.5) * DUST_DRIFT_SPEED;

            velocities.push(vx, vy, vz);

            const size = DUST_SIZE_MIN + Math.random() * (DUST_SIZE_MAX - DUST_SIZE_MIN);
            sizes.push(size);

            const opacity = 0.15 + Math.random() * 0.35;
            opacities.push(opacity);
        }

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute('velocity', new THREE.Float32BufferAttribute(velocities, 3));
        geometry.setAttribute('size', new THREE.Float32BufferAttribute(sizes, 1));
        geometry.setAttribute('opacity', new THREE.Float32BufferAttribute(opacities, 1));

        const material = new THREE.PointsMaterial({
            color: 0xccddff,
            size: 1.5,
            transparent: true,
            opacity: 0.4,
            blending: THREE.NormalBlending,
            depthWrite: false,
            sizeAttenuation: true,
            map: sharedParticleTexture
        });

        ambientDust = new THREE.Points(geometry, material);

        ambientDust.position.copy(NEBULA_CENTER);

        ambientDust.visible = false;

        scene.add(ambientDust);
    }

    sharedParticleTexture = createParticleTexture();
    createNeutronStarCore();
    createMagneticBeam();
    createParticleJets();
    createAmbientDust();

    function enter() {
        if (neutronStarCore) neutronStarCore.visible = true;
        if (neutronCoreLight) neutronCoreLight.visible = true;

        if (magneticBeam) magneticBeam.visible = true;

        if (particleJets) particleJets.visible = true;

        if (ambientDust) ambientDust.visible = true;
    }

    function exit() {
        if (neutronStarCore) neutronStarCore.visible = false;
        if (neutronCoreLight) neutronCoreLight.visible = false;

        if (magneticBeam) magneticBeam.visible = false;

        if (particleJets) particleJets.visible = false;

        if (ambientDust) {
            ambientDust.visible = false;
        }
    }

    function update(dt, animT, isInDeepSpace) {
        if (isInDeepSpace && neutronStarCore) {
            let revealProgress = 0;
            if (animT > 0.5) {
                revealProgress = (animT - 0.5) / 0.5;
            }

            const easeScale = revealProgress * revealProgress * revealProgress;
            const currentScale = Math.max(0.001, easeScale);
            neutronStarCore.scale.setScalar(currentScale);
            if (magneticBeam) magneticBeam.scale.setScalar(currentScale);
            if (particleJets) particleJets.scale.setScalar(currentScale);
            if (ambientDust) ambientDust.scale.setScalar(currentScale);
        }

        if (isInDeepSpace && neutronStarCore && neutronStarCore.visible) {
            neutronStarCore.rotation.y += currentRotationSpeed * dt;
            if (magneticBeam) {
                magneticBeam.rotation.y += currentRotationSpeed * dt;
            }
        }

        if (isInDeepSpace && particleJets && particleJets.visible) {
            particleJets.rotation.y += currentRotationSpeed * dt;
            const positions = particleJets.geometry.attributes.position.array;
            const velocities = particleJets.geometry.attributes.velocity.array;

            for (let i = 0; i < PARTICLE_COUNT; i++) {
                const i3 = i * 3;
                const isNorthJet = i < PARTICLE_COUNT / 2;
                positions[i3] += velocities[i3] * dt;
                positions[i3 + 1] += velocities[i3 + 1] * dt;
                positions[i3 + 2] += velocities[i3 + 2] * dt;

                if (isNorthJet) {
                    if (positions[i3 + 1] > BEAM_LENGTH / 2) {
                        positions[i3 + 1] = 0;
                        const angle = Math.random() * Math.PI * 2;
                        const radius = Math.random() * BEAM_RADIUS * 0.8;
                        positions[i3] = Math.cos(angle) * radius;
                        positions[i3 + 2] = Math.sin(angle) * radius;
                    }
                } else {
                    if (positions[i3 + 1] < -BEAM_LENGTH / 2) {
                        positions[i3 + 1] = 0;
                        const angle = Math.random() * Math.PI * 2;
                        const radius = Math.random() * BEAM_RADIUS * 0.8;
                        positions[i3] = Math.cos(angle) * radius;
                        positions[i3 + 2] = Math.sin(angle) * radius;
                    }
                }
            }

            particleJets.geometry.attributes.position.needsUpdate = true;
        }

        if (isInDeepSpace && ambientDust && ambientDust.visible) {
            const positions = ambientDust.geometry.attributes.position.array;
            const velocities = ambientDust.geometry.attributes.velocity.array;

            for (let i = 0; i < DUST_COUNT; i++) {
                const i3 = i * 3;
                positions[i3] += velocities[i3] * dt;
                positions[i3 + 1] += velocities[i3 + 1] * dt;
                positions[i3 + 2] += velocities[i3 + 2] * dt;
                const dx = positions[i3];
                const dy = positions[i3 + 1];
                const dz = positions[i3 + 2];
                const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

                if (dist > DUST_RANGE) {
                    const theta = Math.random() * Math.PI * 2;
                    const phi = Math.acos(2 * Math.random() - 1);
                    const newRadius = Math.random() * DUST_RANGE * 0.3;
                    positions[i3] = newRadius * Math.sin(phi) * Math.cos(theta);
                    positions[i3 + 1] = newRadius * Math.sin(phi) * Math.sin(theta);
                    positions[i3 + 2] = newRadius * Math.cos(phi);
                    velocities[i3] = (Math.random() - 0.5) * DUST_DRIFT_SPEED;
                    velocities[i3 + 1] = (Math.random() - 0.5) * DUST_DRIFT_SPEED;
                    velocities[i3 + 2] = (Math.random() - 0.5) * DUST_DRIFT_SPEED;
                }
            }

            ambientDust.geometry.attributes.position.needsUpdate = true;
        }


    }

    return {
        position: NEBULA_CENTER,
        enter,
        exit,
        update,
        getCore: () => neutronStarCore
    };
}
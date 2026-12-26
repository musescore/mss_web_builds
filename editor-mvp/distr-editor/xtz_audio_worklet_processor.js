

const CONFIG = {
    stateBufferLength: 8,
    kernelLength: 1024,
    sizeSpaceForTimestamp: 1,
    channelCount: 2,
    ringBufferBlockSize: 32,
    inputChunkSize: 4096,
};

//!TODO sync somehow with c++
const TIMESTAMP_SILENT = -2;

class XtzAudioWorkletProcessor extends AudioWorkletProcessor {

    constructor(options) {
        super(options);

        //timestamp for cursor position
        this.timestamp = TIMESTAMP_SILENT;
        this.strideBufferNumber = 0;

        this._ringBufferLength = 0;
        this._curSyncID = 0;

        this._initialized = false;
        this.port.onmessage = this.onProcessMesage.bind(this);
        // Main buffer
        this._readIndex = 0;
        this._writeIndex = 1;
        this._lastBufferPortionRead = false;

        this._requestInfo = {
            numEmptyCells: 0,
            receivedNum: 0
        }
        this._blocksInQueue = 0;

        this._maeInputEnabled = false;
        this._maeInputReady = false;
        this._inputChunk = new Float32Array(CONFIG.inputChunkSize);
        this._inputChunkOffset = 0;
        this._inputChunkTimestamp = 0;
    }

    fillMainBuffer(eventFromMain) {
        this._requestInfo.receivedNum = this._requestInfo.receivedNum + 1;

        let writeIndex = this._writeIndex
    
        if ((writeIndex + 1) % CONFIG.ringBufferBlockSize == this._readIndex) {
            return;
        }

        writeIndex = (writeIndex + 1) % CONFIG.ringBufferBlockSize
        this._writeIndex = writeIndex

        let writePosiiton = writeIndex * this._bufferBlockSize;

        let array = this._outputRingBuffer.subarray(writePosiiton, writePosiiton + this._bufferBlockSize);
        array.set(eventFromMain.data.buf)

        this._syncIdBuffer[writeIndex] = eventFromMain.data.syncID
        this._blocksInQueue = ((this._blocksInQueue + 1) % CONFIG.ringBufferBlockSize);
        // We cant have more than CONFIG.ringBufferBlockSize - 2 blocks in queue
        // Because writeIndex is always one block ahead of readIndex and writeIndex startes from 1
        if (this._blocksInQueue > CONFIG.ringBufferBlockSize - 2) {
            this._blocksInQueue = CONFIG.ringBufferBlockSize - 2;
        }
    }

    onWorkerProcessMessage(eventFromWorker) {
        if (eventFromWorker.data.message == 'recieve_audio') {
            this.fillMainBuffer(eventFromWorker);
        } else if (eventFromWorker.data.message == 'XTZ_WORKER_READY') {

            this._bufferBlockSize = CONFIG.kernelLength * CONFIG.channelCount + CONFIG.sizeSpaceForTimestamp;
            this._ringBufferLength = this._bufferBlockSize * CONFIG.ringBufferBlockSize

            this._outputRingBuffer = new Float32Array(this._ringBufferLength);
            this._syncIdBuffer = new Float32Array(CONFIG.ringBufferBlockSize);

            this._initialized = true;
        } 
    }

    onProcessMesage(eventFromMain) {
        if (eventFromMain.data.message == 'syncID') {
            this._curSyncID = eventFromMain.data.syncID;
        } else if (eventFromMain.data.message == 'maeInputEnabled') {
            this._maeInputEnabled = !!eventFromMain.data.enabled;
            this._maeInputReady = false;
            this._inputChunkOffset = 0;
        } else if (eventFromMain.data.message == 'MessageChannel') {
            this.workerPort = eventFromMain.data.port;
            this.onWorkerProcessMessage = this.onWorkerProcessMessage.bind(this);
            this.workerPort.onmessage = this.onWorkerProcessMessage;
        } else if (eventFromMain.data.message == 'maeAudioInputPort') {
            this.maeInputPort = eventFromMain.data.port;
        } else {
            console.log('Unknown message: ', eventFromMain);
        }
    }


    pullDataBetweenBlock(outputs) {

        let readIndex = (this._readIndex + 1) % CONFIG.ringBufferBlockSize
        if (readIndex == this._writeIndex) {
            return false
        }

        while (this._curSyncID != this._syncIdBuffer[readIndex]) {

            if (readIndex == this._writeIndex) {
                this._readIndex = readIndex - 1
                return false
            }

            readIndex = (readIndex + 1) % CONFIG.ringBufferBlockSize
        }

        this._readIndex = readIndex
        this.doPullDataBetweenBlock(outputs, readIndex)
        return true
    }

    doPullDataBetweenBlock(outputs, readIndex) {

        const leftOutputChannelData = outputs[0][0];
        const rightOutputChannelData = outputs[0][1];
        if (!leftOutputChannelData) {
            return;
        }

        const outputLenth = leftOutputChannelData.length
        let readIndexPortion = readIndex * this._bufferBlockSize;
        this.timestamp = this._outputRingBuffer[readIndexPortion];

        readIndexPortion += CONFIG.sizeSpaceForTimestamp;

        let left = this._outputRingBuffer.subarray(readIndexPortion, readIndexPortion + leftOutputChannelData.length);
        let right = this._outputRingBuffer.subarray(readIndexPortion + CONFIG.kernelLength, readIndexPortion + CONFIG.kernelLength + leftOutputChannelData.length);        

        leftOutputChannelData.set(left);
        rightOutputChannelData.set(right);
        this.signalToMainToSyncTimestamp();

        this.strideBufferNumber = (this.strideBufferNumber + 1) % (CONFIG.kernelLength / outputLenth);
    }

    pullDataInsideBlocks(outputs) {
        
        if (this._curSyncID != this._syncIdBuffer[this._readIndex]) {
            this.strideBufferNumber = 0
            return this.pullDataBetweenBlock(outputs)
        }

        const leftOutputChannelData = outputs[0][0];
        const rightOutputChannelData = outputs[0][1];

        const readIndex = this._readIndex

        const outputLenth = leftOutputChannelData.length
        let readIndexPortion = readIndex * this._bufferBlockSize + this.strideBufferNumber * outputLenth
        readIndexPortion += CONFIG.sizeSpaceForTimestamp;

        let left = this._outputRingBuffer.subarray(readIndexPortion, readIndexPortion + leftOutputChannelData.length);
        let right = this._outputRingBuffer.subarray(readIndexPortion + CONFIG.kernelLength, readIndexPortion + CONFIG.kernelLength + leftOutputChannelData.length);

        leftOutputChannelData.set(left);
        rightOutputChannelData.set(right);

        this.strideBufferNumber = (this.strideBufferNumber + 1) % (CONFIG.kernelLength / outputLenth);
        return true
    }

    signalToWorkerToGenerateBuffer() {

        if (this._requestInfo.receivedNum != this._requestInfo.numEmptyCells) {
            //haven't recieved all buffers from last request
            return
        }

        const numEmptyCells = (this._readIndex - this._writeIndex + CONFIG.ringBufferBlockSize - 1) % CONFIG.ringBufferBlockSize

        this._requestInfo.numEmptyCells = numEmptyCells
        this._requestInfo.receivedNum = 0

        if (this.workerPort) {
            this.workerPort.postMessage({
                message: 'request_audio',
                numEmptyCells: this._requestInfo.numEmptyCells
            });
        }
    }

    signalToMainToSyncTimestamp(){
        this.port.postMessage({
            message: 'SYNC_TIMESTAMP',
            type: "sync_timestamp",
            timestamp: this.timestamp,
        });
    }

    hasInput(inputs) {
        const inputChannels = inputs[0];
        return !!(inputChannels && inputChannels.length > 0 && inputChannels[0] && inputChannels[0].length > 0);
    }

    updateMaeInputReady(inputs) {
        if (!this._maeInputEnabled || this._maeInputReady || !this.hasInput(inputs)) {
            return;
        }

        this._maeInputReady = true;
    }

    sendInputChunk() {
        const buf = this._inputChunkOffset === this._inputChunk.length
            ? this._inputChunk
            : this._inputChunk.slice(0, this._inputChunkOffset);
        const outTimestamp = this._inputChunkTimestamp;
        this._inputChunk = new Float32Array(CONFIG.inputChunkSize);
        this._inputChunkOffset = 0;

        if (this.maeInputPort) {
            const maeBuf = buf.slice();
            this.maeInputPort.postMessage({
                message: "recordedAudioChunk",
                buf: maeBuf,
                outTimestamp,
                sampleRate,
            }, [maeBuf.buffer]);
        }

        if (outTimestamp < 0) {
            return;
        }

        this.port.postMessage({
            message: "RECORDED_AUDIO_CHUNK",
            type: "recorded_audio_chunk",
            buf,
            outTimestamp,
        }, [buf.buffer]);
    }

    captureMaeInput(inputs, outTimestamp) {
        const countIn = outTimestamp <= -1 && outTimestamp > -2;
        if (!this._maeInputEnabled || !this._maeInputReady || (outTimestamp < 0 && !countIn) || !this.hasInput(inputs)) {
            return;
        }

        if (this._inputChunkOffset > 0 && (this._inputChunkTimestamp < 0) !== countIn) {
            this.sendInputChunk();
        }

        const inputChannels = inputs[0];
        const inputLength = inputChannels[0].length;
        let source;

        if (inputChannels.length === 1) {
            source = inputChannels[0];
        } else {
            source = new Float32Array(inputLength);
            for (let i = 0; i < inputLength; i++) {
                let sum = 0;
                for (let ch = 0; ch < inputChannels.length; ch++) {
                    sum += inputChannels[ch][i];
                }
                source[i] = sum / inputChannels.length;
            }
        }

        let sourceOffset = 0;
        while (sourceOffset < inputLength) {
            if (this._inputChunkOffset === 0) {
                this._inputChunkTimestamp = countIn ? outTimestamp : outTimestamp + sourceOffset / sampleRate;
            }

            const available = this._inputChunk.length - this._inputChunkOffset;
            const samplesToCopy = Math.min(available, inputLength - sourceOffset);
            this._inputChunk.set(source.subarray(sourceOffset, sourceOffset + samplesToCopy), this._inputChunkOffset);

            this._inputChunkOffset += samplesToCopy;
            sourceOffset += samplesToCopy;

            if (this._inputChunkOffset === this._inputChunk.length) {
                this.sendInputChunk();
            }
        }
    }

    process(inputs, outputs) {
        if (!this._initialized) {
            return true;
        }

        this.updateMaeInputReady(inputs);
        if (this._maeInputEnabled && !this._maeInputReady) {
            return true;
        }

        let renderedOutput = false;
        if (this.strideBufferNumber == 0) {
            renderedOutput = this.pullDataBetweenBlock(outputs);
            this._blocksInQueue = this._blocksInQueue - 1 < 0 ? 0 : this._blocksInQueue - 1;
            this.signalToWorkerToGenerateBuffer();
        } else {
            renderedOutput = this.pullDataInsideBlocks(outputs)
        }

        if (!renderedOutput) {
            return true;
        }

        const renderedStride = this.strideBufferNumber === 0 ? 0 : this.strideBufferNumber - 1;
        const outputTimestamp = this.timestamp >= 0
            ? this.timestamp + (renderedStride * outputs[0][0].length) / sampleRate
            : this.timestamp;

        this.captureMaeInput(inputs, outputTimestamp);
        
        return true;
    }
}

registerProcessor('xtz_audio_worklet_processor', XtzAudioWorkletProcessor)
console.info("[XtzAudioWorkletProcessor] loaded")

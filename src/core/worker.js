const { parentPort, workerData } = require('node:worker_threads')
const { scan } = require('./scan')
const { compactDatabase } = require('./database')

const report = progress => parentPort.postMessage({ progress })
const job = workerData.compact
  ? compactDatabase({ ...workerData.compact, progress: report }).then(() => true)
  : scan({ ...workerData, onProgress: report })
job.then(plan => parentPort.postMessage({ plan }))
  .catch(error => { throw error })

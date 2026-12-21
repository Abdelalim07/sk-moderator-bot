import { parentPort, workerData } from 'node:worker_threads';
import { openAIDatabase } from '../../src/ai/database.mjs';
import { reserveTavilyCredit, reserveExaSearch, reserveJinaRequest } from '../../src/ai/quota.mjs';

const db=await openAIDatabase(workerData.directory,{bootId:'quota-worker-'+workerData.workerId});
try{
 const now=new Date('2026-12-21T12:00:00.000Z');
 let tavily=0,exa=0,jina=0;
 for(let index=0;index<12;index++){
  if(reserveTavilyCredit(db,{tavilyMonthlyLimit:5},now).allowed)tavily++;
  if(reserveExaSearch(db,{exaMonthlyMicrosLimit:12_000},now).allowed)exa++;
  if(reserveJinaRequest(db,{jinaRpmLimit:2},now.getTime()).allowed)jina++;
 }
 parentPort.postMessage({tavily,exa,jina});
}finally{db.close();}

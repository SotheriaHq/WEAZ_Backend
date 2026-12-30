'use strict';
// Test harness only. Prevent accidental provider traffic from Node children.
// The fixture supplies a local mock fetch for the exact synthetic capture.
const net=require('node:net');
const port=Number(process.env.ISOLATED_REFUND_REHEARSAL_PG_PORT);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Explicit isolated loopback PostgreSQL port required');
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
  const raw=Array.isArray(args[0])?args[0][0]:args[0];
  const options=typeof raw==='object'&&raw!==null?raw:{port:raw,host:args[1]};
  if(Number(options.port)!==port||!['127.0.0.1','localhost','::1'].includes(String(options.host??''))||options.path)
    throw new Error('Isolated refund rehearsal blocks non-fixture socket');
  return connect.apply(this,args);
};
global.fetch=async()=>{throw new Error('Isolated refund rehearsal blocks real fetch; fixture mock required');};

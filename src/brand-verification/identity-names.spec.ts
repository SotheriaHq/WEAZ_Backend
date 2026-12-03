import {compareIdentityNames as compare} from './identity-names';
describe('legal components',()=>{
 it.each([
   [' ADA ','O’Malley','ada',"O'Malley",'VERIFIED'],
   ['Ada','Okoro-Eze','Ada','Okoro','REVIEW'],
   ['Ada','Eze','Eze','Ada','REVIEW'],
   ['A','Eze','Ada','Eze','REVIEW'],
   ['Ada','Eze','Ada','Okoro','FAILED'],
   ['Ada','Eze','Ada','', 'REVIEW'],
 ])('%s %s / %s %s',(firstName,lastName,first,last,state)=>{
   expect(compare({firstName,lastName},{firstName:first,lastName:last}).state).toBe(state);
 });
 it('routes a conflicting authoritative middle name to review',()=>{
 const p={firstName:'Ada',lastName:'Eze'};expect(compare({...p,middleName:'Joy'},{...p,middleName:'Ann'}).state).toBe('REVIEW');
 expect(compare(p,p).middleName).toBe('UNAVAILABLE');
 });
});

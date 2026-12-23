import { rankDiscovery, scoreDiscoveryCandidates, type DiscoveryCandidate } from './runway-discovery-ranking';
import { parseDiscoveryRequest } from './runway-discovery.service';

const now=Date.parse('2026-01-10T12:00:00Z');
const item=(id:string,ownerId:string,overrides:Partial<DiscoveryCandidate>={}):DiscoveryCandidate=>({
  id,ownerId,createdAt:new Date(now-86400000),categoryId:'silk',tags:['adire'],features:['fabric','occasion'],
  impressions:null,brandImpressions:null,engagements:null,...overrides,
});
const anchor={categoryId:'silk',tags:['adire'],features:['fabric','occasion']};
describe('organic discovery ranking',()=>{
  it('prioritizes contextual fashion relevance over high raw engagement or brand labels',()=>{
    const related=item('related','brandA');
    const different=item('different','brandB',{categoryId:'casual',tags:['other'],features:['cotton'],impressions:200000,engagements:200000,brandImpressions:300000});
    expect(rankDiscovery([different,related],anchor,now).map(row=>row.id)).toEqual(['related','different']);
  });
  it('gives underexposed measured candidates an opportunity and missing analytics a neutral fallback',()=>{
    const low=item('low','A',{impressions:10,brandImpressions:12,engagements:3});
    const high=item('high','B',{impressions:1000,brandImpressions:1500,engagements:300});
    const unknown=item('unknown','C');
    expect(scoreDiscoveryCandidates([high,unknown,low],anchor,now).map(x=>x.row.id)).toEqual(['low','unknown','high']);
    const score=(row:DiscoveryCandidate)=>scoreDiscoveryCandidates([row],anchor,now)[0].score;
    expect(score(item('missing','A',{engagements:99999}))).toEqual(score(item('missing','A')));
  });
  it('uses the first approved publication instead of old draft creation, while legacy keeps conservative creation age',()=>{
    const createdAt=new Date(now-90*86400000);
    const fresh=item('fresh','A',{createdAt,publishedAt:new Date(now-1000)});
    const legacy=item('legacy','B',{createdAt});
    expect(rankDiscovery([legacy,fresh],anchor,now)[0].id).toBe('fresh');
  });
  it('interleaves diverse owners within each six-card group and does not fabricate when scarce',()=>{
    const rows=[...Array.from({length:8},(_,i)=>item('a'+i,'A')),
      ...['B','C','D','E','F'].map((brand,i)=>item('b'+i,brand,{features:[],tags:[],categoryId:null}))];
    const result=rankDiscovery(rows,anchor,now);
    expect(new Set(result.slice(0,6).map(row=>row.ownerId)).size).toBeGreaterThanOrEqual(4);
    expect(new Set(result.map(row=>row.id)).size).toBe(rows.length);
    expect(rankDiscovery(rows.slice(0,2),anchor,now)).toHaveLength(2);
    expect(rankDiscovery(rows,anchor,now)).toEqual(result);
  });
  it('validates bounded literal filters and explicit modes without defaulting an invalid sort',()=>{
    const id='01234567-89ab-4cde-8fab-0123456789ab';
    expect(parseDiscoveryRequest({anchorDesignId:id})).toMatchObject({sort:'recommended',limit:6,query:'',tag:'',category:''});
    expect(parseDiscoveryRequest({anchorDesignId:id,query:'literal %_ text',tag:'aso-oke',category:'formal',sort:'random',limit:'24'})).toMatchObject({sort:'random',limit:24,query:'literal %_ text'});
    for(const input of [{sort:'followerCount'},{limit:'25'},{anchorDesignId:'not-uuid'},{cursor:['forged']},{query:'x'.repeat(101)}])
      expect(()=>parseDiscoveryRequest({anchorDesignId:id,...input})).toThrow();
  });
});
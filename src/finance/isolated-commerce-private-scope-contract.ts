export abstract class IndependentlyIssuedPilotScope {
  abstract requireCurrentPilot(actorId:string,route:string):Promise<string>;
}

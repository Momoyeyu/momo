/** Some QQ profile and history sources return the account number in the nickname field. */
export function qqDisplayName(peerId:string|null|undefined,...candidates:(string|null|undefined)[]):string|undefined {
  const number=peerId?.replace(/^group:/,'');
  for(const value of candidates){
    const name=value?.trim();
    if(name && name!==peerId && name!==number)return name;
  }
}

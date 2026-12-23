import assert from "node:assert/strict";
import test from "node:test";
import { SUPPORT_CATEGORIES, BUSINESS_IMPACTS, classifyIntake, needsDevice } from "./smart-ticket.ts";

test("all 48 category/impact combinations return valid priority and tags", () => {
  for (const c of SUPPORT_CATEGORIES) for (const i of BUSINESS_IMPACTS) {
    const result = classifyIntake(c.id, i.id);
    assert.equal(result.priority, c.id === "security_issue" && ["low", "normal"].includes(i.priority) ? "high" : i.priority);
    assert.ok(result.tags.includes(`issue_${c.id}`));
    assert.ok(result.tags.includes(`route_${c.route}`));
    if (i.id === "critical_outage") assert.ok(result.tags.includes("critical_escalation"));
  }
});
test("invalid input fails closed", () => {
  assert.throws(() => classifyIntake("invalid", "can_continue"));
  assert.throws(() => classifyIntake("other", "invalid"));
});
test("all twelve categories ask for computer name", () => {
  assert.equal(SUPPORT_CATEGORIES.filter(c => needsDevice(c.id)).length, 12);
  assert.equal(needsDevice(""), false);
});

import { intakeFields, validateContact, validateIntakeDetails, intakeDetailLines, intakeDetailTags, EHR_SYSTEMS } from "./smart-ticket-fields.ts";
import { parseIntakeAi } from "./smart-ticket-ai.ts";
test("editable contact data is validated independently of account identity", () => {
  const c = validateContact({ name:" Jane Doe ", email:"jane@example.com", facility:"Facility A", callback:"1234" });
  assert.equal(c.name,"Jane Doe"); assert.equal(c.facility,"Facility A");
  assert.throws(()=>validateContact({...c,email:"bad"})); assert.throws(()=>validateContact({...c,facility:""}));
});
test("printer identification is required and retained in Zendesk detail", () => {
  assert.throws(()=>validateIntakeDetails("printer_scanner",{}),/Printer name or location/);
  const values=validateIntakeDetails("printer_scanner",{printer:"Nursing station",extension:"ignored"});
  assert.deepEqual(values,{printer:"Nursing station"});
  assert.deepEqual(intakeDetailLines("printer_scanner",values),["Printer name or location: Nursing station"]);
});
test("phone, physical fax, eFax show and validate only relevant fields", () => {
  for(const service of ["Phone","Physical fax","eFax"]) {
    const key=service==="Phone"?"extension":"fax";
    assert.ok(intakeFields("phone_fax",{phoneType:service}).some(f=>f.key===key));
    assert.throws(()=>validateIntakeDetails("phone_fax",{phoneType:service}));
    const result=validateIntakeDetails("phone_fax",{phoneType:service,extension:"105",fax:"5551234"});
    assert.equal(result[key],service==="Phone"?"105":"5551234");
    assert.equal(result[key==="fax"?"extension":"fax"],undefined);
    assert.equal(intakeDetailTags("phone_fax",result).length,1);
  }
  assert.throws(()=>validateIntakeDetails("phone_fax",{phoneType:"invalid"}));
});
test("EHR selections, other software and security incident types are validated", () => {
  for(const ehr of EHR_SYSTEMS.slice(0,3)) assert.equal(validateIntakeDetails("software_ehr",{ehr}).ehr,ehr);
  assert.throws(()=>validateIntakeDetails("software_ehr",{ehr:"Other software"}));
  assert.equal(validateIntakeDetails("software_ehr",{ehr:"Other software",software:"App"}).software,"App");
  assert.deepEqual(intakeDetailTags("security_issue",validateIntakeDetails("security_issue",{security:"Spam email"})),["sub_spam_email"]);
  assert.throws(()=>validateIntakeDetails("security_issue",{security:"invalid"}));
});
test("onboarding required fields, date and access choices are validated", () => {
  const v={firstName:"Jane",lastName:"Doe",jobTitle:"Nurse",department:"Care",employeeFacility:"Facility A",startDate:"2027-01-02",access:"Microsoft 365 / Outlook\nPointClickCare (PCC)",equipment:"Computer / Laptop"};
  assert.deepEqual(validateIntakeDetails("new_employee",v),v);
  assert.throws(()=>validateIntakeDetails("new_employee",{...v,startDate:"2027-02-30"}));
  assert.throws(()=>validateIntakeDetails("new_employee",{...v,access:"admin credentials"}));
});
test("equipment quantity, required fields and category changes",()=>{
  assert.throws(()=>validateIntakeDetails("equipment_request",{equipmentName:"Laptop",quantity:"0"}));
  assert.deepEqual(validateIntakeDetails("equipment_request",{equipmentName:"Laptop",quantity:"2",fax:"unused"}),{equipmentName:"Laptop",quantity:"2"});
  assert.deepEqual(validateIntakeDetails("other",{fax:"unused"}),{});
});
test("AI output must be valid JSON with a known advisory route",()=>{
  assert.deepEqual(parseIntakeAi('{"summary":"Printer offline","route":"onsite"}'),{summary:"Printer offline",route:"onsite"});
  assert.equal(parseIntakeAi('{"summary":"Test","route":"admin"}'),null);
  assert.equal(parseIntakeAi('invalid'),null);
});
